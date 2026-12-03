import * as THREE from 'three';
import type {
  Axis, CallArg, ContractKind, DeformType, Expr, Falloff, FnDef, LinkAlign, NodeProp, Param, PointBlock, PointStmt, PrimKind,
  SculptMode, Statement, StructParam, VerifyRef,
} from './ast';
import { DslError } from './errors';
import {
  BUILTINS, evalExpr, evalValue, evalFinite, truthy, boundedRange, MAX_LOOP_ITERS, MAX_FN_DEPTH,
  applyType, cloneValue, pushInScope, asNumber, asInt, asVec3, asList, num as dnum,
  type FnEnv, type DslValue,
} from './expr';
import { parse } from './parser';
import { buildPrimitive, type PrimitiveParams } from '../geometry/build';
import { buildSurfaceGeometry, buildLoftGeometry, geometryFromRaw, MAX_CREATE_VERTS, type Tri } from '../geometry/create';
import type { CreateStmt, CreateStmtInner, ArchSpanStmt, CreateShape, SdfStmt, DyntopoState } from './ast';
import { buildTube, type TubeParams } from '../geometry/tube';
import {
  extractSurfaceNetsWithReport, sdfAABB, sdfEval, sdfTotalSmoothMargin, sdfMinFeatureRadius, sdfHasPlane,
  MAX_SDF_VOXELS, type SdfNode, type SdfAABB, type V3,
} from '../geometry/sdf';
import {
  remeshIsotropic, remeshVoxel, refineLocalBotschKobbelt, dyntopoTargetLength, dyntopoFlood,
  DYNTOPO_DEFAULT_DETAIL, DYNTOPO_MIN_L, type DyntopoMethod, type DyntopoMode, type DyntopoState as RemeshDyntopoState,
} from '../geometry/remesh';
import { closestTriangleOnBvh } from '../geometry/meshQuery';
import { type SymmetryAxis } from '../geometry/modifiers';
import {
  MAX_TRIS_PER_NODE,
  applyDeform,
  applyDisplace,
  applySculpt,
  applySmooth,
  cloneGeometry,
  mirrorGeometry,
  subdivide,
  triangleCount,
  type DeformAxis,
} from '../geometry/modifiers';
import {
  aabbSeparation, buildTriangleBVH, collectMeshes, manifoldReport, meshApart, meshSignature, meshWorldTriangles,
  meshConnectedComponents, meshSelfIntersections,
  pointInsideMeshBvh, pointToMeshDistBvh, symmetricCheck, trisAABB, type WorldTri,
} from '../geometry/meshQuery';

// ---------------- materials (B3D v3: opacity + emissive) ----------------

export interface MaterialSpec {
  color: string;
  roughness: number;
  metalness: number;
  /** 0..1 clamped; default 1.0. transparent = opacity<1; depthWrite = opacity>=1. */
  opacity: number;
  /** #hex; default #000000. */
  emissive: string;
  /** 0..10 clamped; default 1.0 when `emissive` is given in a call, else 0. */
  emissiveIntensity: number;
}

export const DEFAULT_MATERIAL: MaterialSpec = {
  color: '#c8c8c8', roughness: 0.8, metalness: 0, opacity: 1, emissive: '#000000', emissiveIntensity: 0,
};

// ---------------- B3D v2 safety caps ----------------
/** Max nesting depth of `struct` calls (direct + mutual recursion). */
export const MAX_CALL_DEPTH = 16;
/** Max iterations per `for` loop. */
export { MAX_LOOP_ITERS };
/** Max nesting depth of `fn` calls (direct + mutual recursion). */
export { MAX_FN_DEPTH };
/** Max total scene nodes (mesh + group) in the whole forest. */
export const MAX_SCENE_NODES = 1000;
/** Max total triangles across all meshes. */
export const MAX_TOTAL_TRIS = 300_000;
/** Re-export per-node cap. */
export { MAX_TRIS_PER_NODE };

/** Conservative per-segment upper bound to prevent runaway allocation. */
const MAX_SEGMENT = 8192;
/** Degenerate tube guard: total curve length must exceed this. */
const MIN_TUBE_LENGTH = 1e-6;
/** Degenerate tube guard: consecutive-point dedup epsilon. */
const TUBE_DEDUP_EPS = 1e-9;

// ---------------- scene graph ----------------

interface BaseNode {
  name?: string;
  matrix: THREE.Matrix4;
  material: MaterialSpec;
  /** B3D v3 invisible local-space reference points (name -> local Vector3); 0 triangles. */
  anchors: Map<string, THREE.Vector3>;
  /** B3D v4 oriented-anchor data (name -> local `dir`/`up`); 0 triangles. `anchors` keeps `at`. */
  anchorOrient: Map<string, AnchorOrientation>;
  /** parent in scene forest (set after build); world matrix = root->leaf product. */
  parent?: SceneNode;
}

export interface MeshNode extends BaseNode { kind: 'mesh'; geometry: THREE.BufferGeometry; /** B3D v5.5 dyntopo state. */ dyntopo?: DyntopoState; }
export interface GroupNode extends BaseNode { kind: 'group'; children: SceneNode[]; }
export type SceneNode = MeshNode | GroupNode;

/** B3D v3 scoped node-reference map entry. */
export interface NodeRef { node: SceneNode; }

/** B3D v4 oriented-anchor local-space `dir`/`up` (defaults dir:(0,1,0) up:(0,0,1)). */
export interface AnchorOrientation { dir: THREE.Vector3; up: THREE.Vector3; }

interface Scope {
  vars: Map<string, DslValue>;
  material: string;
  current: SceneNode[];
  /** B3D v3 scoped node references; child scopes chain to parent. */
  nodeRefs: Map<string, NodeRef>;
  parentScope?: Scope;
  /** pure-fn environment (fns + module-level lets + root vars). */
  fnEnv: FnEnv;
}

/** Record of a `sculpt` command + how many raw vertices moved. */
export interface SculptRecord {
  line: number;
  col: number;
  node?: string;
  moved: number;
}

// ---------------- B3D v3 contracts ----------------

export interface ContractResult {
  passed: boolean;
  kind: ContractKind;
  line: number;
  col: number;
  message: string;
}

/** Full interpretation result. `nodes` is what `interpretSource` returns. */
export interface InterpretResult {
  nodes: SceneNode[];
  stats: { nodes: number; meshes: number; groups: number; verts: number; tris: number };
  warnings: string[];
  sculpts: SculptRecord[];
  /** B3D v3 non-destructive contract outcomes (assert + verify_*). */
  contracts: ContractResult[];
}

// ---- deferred (two-phase) verifier binding ----

type ResolvedRef =
  | { type: 'point'; point: THREE.Vector3 }
  | { type: 'anchor'; node: SceneNode; anchor: string }
  | { type: 'node'; node: SceneNode }
  | { type: 'missing'; name: string }
  | { type: 'scene' };

interface PendingContract {
  kind: ContractKind;
  line: number;
  col: number;
  // assert
  assertExpr?: Expr;
  assertVars?: Map<string, DslValue>;
  assertFnEnv?: FnEnv;
  // verify_touch
  a?: ResolvedRef;
  b?: ResolvedRef;
  tol?: number;
  // verify_seated
  top?: ResolvedRef;
  base?: ResolvedRef;
  // verify_grounded
  node?: ResolvedRef;
  // verify_apart
  min?: number;
  // ---- B3D v4 ----
  // verify_inside
  inner?: ResolvedRef;
  outer?: ResolvedRef;
  margin?: number;
  // verify_symmetric
  axis?: Axis;
  // verify_upright
  maxTilt?: number;
  // scene roots for scene-keyword verifiers
  sceneRoots?: SceneNode[];
}

/** B3D v4 concrete linked owner target captured in Phase 1. */
export interface LinkTarget {
  /** concrete target owning node (for DAG ordering + linked-pair recording); null for `at`. */
  owner: SceneNode | null;
  /** concrete anchor-owning node; null for `at`. */
  anchorNode: SceneNode | null;
  /** anchor name on `anchorNode`; '' = implicit origin. */
  anchor: string;
  /** literal world point for `at:x,y,z`. */
  point?: THREE.Vector3;
}

/** B3D v4 active-assembly constraint captured in Phase 1, applied in Phase 2. */
export interface LinkRecord {
  kind: 'link' | 'link_span';
  line: number;
  col: number;
  // link
  source?: SceneNode;            // outermost named owner to transform
  sourceAnchorNode?: SceneNode;  // node carrying the source anchor
  sourceAnchor?: string;         // '' = implicit origin
  target?: LinkTarget;
  align?: LinkAlign;
  // link_span
  bar?: SceneNode;
  a?: LinkTarget;
  b?: LinkTarget;
  axis?: Axis;
}

interface StructDef { name: string; params: StructParam[]; body: Statement[]; line: number; col: number; }

/** B3D v5 arch_span Phase-2 record. */
export interface ArchRecord {
  kind: 'arch_span';
  node: SceneNode;
  ownerA: LinkTarget;
  ownerB: LinkTarget;
  shape: CreateShape;
  rise: number | undefined;
  radius: number;
  segments: number;
  radialSegments: number;
  up: THREE.Vector3;
  pin: 'ground' | 'structure';
  line: number;
  col: number;
}

/** Parse + interpret B3D source into a SceneNode[] forest. Safe & deterministic. */
export function interpretSource(source: string): SceneNode[] {
  return interpret(source).nodes;
}

/** B3D v3: parse + interpret, returning nodes + stats + warnings + sculpt records + contracts. */
export function interpret(source: string): InterpretResult {
  const program = parse(source);
  const interp = new Interpreter();
  const nodes = interp.run(program);
  const contracts = interp.finishContracts(nodes);
  const stats = collectStats(nodes);
  const warnings = [...interp.warnings];
  return { nodes, stats, warnings, sculpts: interp.sculpts, contracts };
}

export class Interpreter {
  private readonly materials = new Map<string, MaterialSpec>([['default', { ...DEFAULT_MATERIAL }]]);
  private readonly structs = new Map<string, StructDef>();
  /** B3D v3 hoisted pure `fn` definitions. */
  private readonly fns = new Map<string, FnDef>();

  readonly warnings: string[] = [];
  readonly sculpts: SculptRecord[] = [];

  private callDepth = 0;
  private nodeCount = 0;
  private totalTris = 0;

  private readonly pending: PendingContract[] = [];
  /** non-destructive contract results (also returned). */
  readonly contracts: ContractResult[] = [];

  // ---------------- B3D v4 4-phase pipeline ----------------
  /** Phase-1 captured active-assembly constraints. */
  readonly links: LinkRecord[] = [];
  /** B3D v5 Phase-1 captured arch_span records (applied Phase-2 after links). */
  readonly archs: ArchRecord[] = [];
  /** Phase-2 derived mesh-level adjacency (owner meshes connected by link/link_span). */
  readonly linkedPairs: Array<[SceneNode, SceneNode]> = [];
  private linksApplied = false;

  run(program: Statement[]): SceneNode[] {
    // hoist struct definitions (no nodes emitted); duplicate -> DslError
    this.structs.clear();
    collectStructs(program, this.structs);
    // hoist pure fn definitions; duplicate + collision checks
    this.fns.clear();
    collectFns(program, this.fns);
    checkNameCollisions(this.structs, this.fns);

    const roots: SceneNode[] = [];
    this.nodeCount = 0;
    this.totalTris = 0;
    this.callDepth = 0;
    this.pending.length = 0;
    this.contracts.length = 0;
    this.links.length = 0;
    this.archs.length = 0;
    this.linkedPairs.length = 0;
    this.linksApplied = false;

    const rootVars = new Map<string, DslValue>();
    const fnEnv: FnEnv = { fns: this.fns, moduleLets: rootVars };
    const scope = this.makeScope(undefined, 'default', fnEnv);
    scope.vars = rootVars; // module-level lets live in root scope vars
    this.runBlock(program, scope, roots);
    return roots;
  }

  /** B3D v4 Phase 2 -> Phase 3: apply DAG assembly links, then evaluate contracts on settled world matrices. */
  finishContracts(roots: SceneNode[]): ContractResult[] {
    setParents(roots, undefined);
    this.applyLinks(roots);              // Phase 2
    const out: ContractResult[] = [];
    for (const p of this.pending) out.push(this.evalPending(p, roots));  // Phase 3
    this.contracts.length = 0;
    this.contracts.push(...out);
    return out;
  }

  // ===================== B3D v4 Phase 2: DAG assembly solver =====================

  /** Apply all captured `link`/`link_span` in topological order. Idempotent. */
  applyLinks(roots: SceneNode[]): void {
    if (this.linksApplied) return;
    this.linksApplied = true;
    setParents(roots, undefined);
    const records = this.links;
    if (records.length === 0) {
      for (const rec of this.archs) this.applyArchSpan(rec);   // B3D v5 archs even without links
      return;
    }

    const ownerOf = (rec: LinkRecord): SceneNode => (rec.kind === 'link' ? rec.source! : rec.bar!);

    // ---- over-constraint: same owner transformed by >1 link, or link+link_span ----
    const counts = new Map<SceneNode, number>();
    for (const rec of records) {
      const owner = ownerOf(rec);
      if (counts.has(owner)) {
        throw new DslError(
          `over-constraint: node '${owner.name ?? owner.kind}' is targeted by multiple link/link_span constraints; a rigid owner may have at most one assembly constraint`,
          rec.line, rec.col, 'semantic',
        );
      }
      counts.set(owner, 1);
    }

    // ---- build directed graph: a -> b means `a` settles before `b` ----
    const adjacency = new Map<SceneNode, Set<SceneNode>>();   // a -> b
    const indegree = new Map<SceneNode, number>();
    const involved = new Set<SceneNode>();
    const addNode = (n: SceneNode): void => { if (!adjacency.has(n)) adjacency.set(n, new Set()); if (!indegree.has(n)) indegree.set(n, 0); involved.add(n); };
    const addEdge = (a: SceneNode, b: SceneNode, line: number, col: number): void => {
      addNode(a); addNode(b);
      if (a === b) throw new DslError(`cycle in assembly graph: node '${a.name ?? a.kind}' depends on itself (A -> A)`, line, col, 'semantic');
      const set = adjacency.get(a)!;
      if (!set.has(b)) { set.add(b); indegree.set(b, (indegree.get(b) ?? 0) + 1); }
    };

    for (const rec of records) {
      const owner = ownerOf(rec); addNode(owner);
      if (rec.kind === 'link') {
        const t = rec.target!;
        if (t.owner) addEdge(t.owner, owner, rec.line, rec.col);     // targetOwner -> sourceOwner
      } else {
        if (rec.a!.owner) addEdge(rec.a!.owner, owner, rec.line, rec.col);   // ownerA -> barNode
        if (rec.b!.owner) addEdge(rec.b!.owner, owner, rec.line, rec.col);   // ownerB -> barNode
      }
    }

    // ---- Kahn topological sort ----
    const order: SceneNode[] = [];
    const ready: SceneNode[] = [];
    for (const n of involved) if ((indegree.get(n) ?? 0) === 0) ready.push(n);
    while (ready.length) {
      const n = ready.shift()!;
      order.push(n);
      for (const m of adjacency.get(n) ?? []) {
        indegree.set(m, (indegree.get(m) ?? 0) - 1);
        if ((indegree.get(m) ?? 0) === 0) ready.push(m);
      }
    }
    if (order.length < involved.size) {
      // cycle: find a record touching a still-cycled node for line/col
      const cycled = new Set<SceneNode>();
      for (const n of involved) if (!order.includes(n)) cycled.add(n);
      let line = records[records.length - 1]!.line; let col = records[records.length - 1]!.col;
      for (const rec of records) { if (cycled.has(ownerOf(rec))) { line = rec.line; col = rec.col; break; } }
      const names = [...cycled].map((n) => n.name ?? n.kind).join(', ');
      throw new DslError(`cycle in assembly graph (A -> B -> A): ${names}`, line, col, 'semantic');
    }

    // ---- apply in topological order ----
    const rank = new Map<SceneNode, number>(); order.forEach((n, i) => rank.set(n, i));
    const sorted = records.slice().sort((a, b) => (rank.get(ownerOf(a)) ?? 0) - (rank.get(ownerOf(b)) ?? 0));
    for (const rec of sorted) {
      if (rec.kind === 'link') this.applyLink(rec);
      else this.applyLinkSpan(rec);
    }
    // B3D v5 arch_span: depends on ownerA/ownerB; runs AFTER link/link_span settle upstream nodes.
    for (const rec of this.archs) this.applyArchSpan(rec);
  }

  private applyLink(rec: LinkRecord): void {
    const owner = rec.source!;
    const anchorNode = rec.sourceAnchorNode!;
    const anchorName = rec.sourceAnchor ?? '';
    const align = rec.align ?? 'none';

    const Ps = anchorWorld(anchorNode, anchorName);            // source anchor world pos (recompute)
    const Ds = anchorWorldDir(anchorNode, anchorName);         // source anchor world dir
    const Us = anchorWorldUp(anchorNode, anchorName);          // source anchor world up

    const tgt = targetFrameWorld(rec.target!);                 // target anchor world frame (after upstream settled)
    const Pt = tgt.p; const Dt = tgt.dir; const Ut = tgt.up;

    if (align === 'none') {
      applyWorldTransform(owner, new THREE.Matrix4().makeTranslation(Pt.x - Ps.x, Pt.y - Ps.y, Pt.z - Ps.z));
    } else {
      const dstDir = align === 'opposite' ? Dt.clone().negate() : Dt.clone();
      const q1 = new THREE.Quaternion().setFromUnitVectors(Ds, dstDir);
      let Q = q1.clone();
      // twist alignment of up (projected perpendicular to dstDir)
      const upS = projectPerp(Us.clone().applyQuaternion(q1), dstDir);
      const upT = projectPerp(Ut, dstDir);
      if (upS.length() > 1e-9 && upT.length() > 1e-9) {
        upS.normalize(); upT.normalize();
        const angle = Math.atan2(dstDir.dot(upS.clone().cross(upT)), upS.dot(upT));
        Q = new THREE.Quaternion().setFromAxisAngle(dstDir, angle).multiply(q1);
      }
      // rotate owner around source anchor point, then translate so source anchor -> target
      const R = new THREE.Matrix4().makeRotationFromQuaternion(Q);
      const W = new THREE.Matrix4().makeTranslation(Ps.x, Ps.y, Ps.z)
        .multiply(R)
        .multiply(new THREE.Matrix4().makeTranslation(-Ps.x, -Ps.y, -Ps.z));
      applyWorldTransform(owner, W);
      const Ps2 = anchorWorld(anchorNode, anchorName);
      applyWorldTransform(owner, new THREE.Matrix4().makeTranslation(Pt.x - Ps2.x, Pt.y - Ps2.y, Pt.z - Ps2.z));
    }
    // record mesh-level adjacency for verify_connected
    this.recordLinked(rec.target?.owner ?? null, owner);
  }

  private applyLinkSpan(rec: LinkRecord): void {
    const bar = rec.bar!;
    const A = targetPointWorld(rec.a!); const B = targetPointWorld(rec.b!);
    const len = A.distanceTo(B);
    if (!(len > 1e-6)) throw new DslError(`link_span zero-length span (||B - A|| < 1e-6; got ${len})`, rec.line, rec.col, 'semantic');
    const d = B.clone().sub(A).multiplyScalar(1 / len);
    const mid = A.clone().add(B).multiplyScalar(0.5);
    const axis = rec.axis ?? 'y';
    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const axisVec = axisIdx === 0 ? new THREE.Vector3(1, 0, 0) : axisIdx === 1 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);

    // current bar local + world
    const localBBox = localBBoxOf(bar);
    const localCenter = localBBox ? localBBox.min.clone().add(localBBox.max).multiplyScalar(0.5) : new THREE.Vector3();
    const localExtentAxis = localBBox ? Math.max(0, localBBox.max.getComponent(axisIdx) - localBBox.min.getComponent(axisIdx)) : 0;

    const barWorld = worldMatrix(bar);
    const p0 = new THREE.Vector3(); const R0 = new THREE.Quaternion(); const s0 = new THREE.Vector3();
    barWorld.decompose(p0, R0, s0);
    // strip scale for clean rotation baseline
    const R0clean = new THREE.Quaternion().setFromEuler(new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().makeRotationFromQuaternion(R0)));
    void R0clean;

    const currentWorldAxis = axisVec.clone().applyQuaternion(R0);
    const qAdd = new THREE.Quaternion().setFromUnitVectors(currentWorldAxis.clone().normalize(), d);
    const Rprime = qAdd.multiply(R0).normalize();

    // scales: axial -> len (world extent == len); other components keep current local scale
    const sPrime = s0.clone();
    sPrime.setComponent(axisIdx, localExtentAxis > 1e-9 ? len / localExtentAxis : len);

    // pos = mid - R' * (s' * localCenter)   [requirement fix #3: non-centered local bbox]
    const scaledCenter = localCenter.clone(); scaledCenter.setComponent(0, scaledCenter.x * sPrime.x); scaledCenter.setComponent(1, scaledCenter.y * sPrime.y); scaledCenter.setComponent(2, scaledCenter.z * sPrime.z);
    const rotatedScaledCenter = scaledCenter.clone().applyQuaternion(Rprime);
    const worldPos = mid.clone().sub(rotatedScaledCenter);

    // build world matrix; convert into bar-local (parent space)
    const Mworld = new THREE.Matrix4().compose(worldPos, Rprime, sPrime);
    const pw = bar.parent ? worldMatrix(bar.parent) : new THREE.Matrix4();
    const Mlocal = pw.clone().invert().multiply(Mworld);
    bar.matrix.copy(Mlocal);

    // adjacency for verify_connected
    this.recordLinked(rec.a!.owner, bar);
    this.recordLinked(rec.b!.owner, bar);
  }

  private recordLinked(aOwner: SceneNode | null, bOwner: SceneNode): void {
    const aMeshes = aOwner ? collectMeshes(aOwner) : [];
    const bMeshes = collectMeshes(bOwner);
    for (const x of aMeshes) for (const y of bMeshes) { if (x !== y) this.linkedPairs.push([x, y]); }
  }

  // ---- Phase-1 link ref resolution ----
  private resolveLinkSource(ref: VerifyRef, scope: Scope, line: number): { source: SceneNode; sourceAnchorNode: SceneNode; sourceAnchor: string } {
    if (ref.kind === 'at') throw new DslError(`link source must be a named node or node.anchor, not 'at:x,y,z'`, ref.line, ref.col, 'semantic');
    if (ref.kind === 'scene') throw new DslError(`link source cannot be 'scene'`, ref.line, ref.col, 'semantic');
    if (ref.kind === 'ground') throw new DslError(`link source cannot be 'ground(...)'`, ref.line, ref.col, 'semantic');
    const path = ref.path;
    const owner = findNode(scope, path[0]!);
    if (!owner) throw new DslError(`link source references unknown node '${path[0]}'`, ref.line, ref.col, 'semantic');
    const chain = resolveChain(path, scope, line);
    let anchorNode = owner; let anchorName = '';
    if (chain.type === 'anchor') { anchorNode = chain.node; anchorName = chain.anchor; }
    else if (chain.type === 'node') { anchorNode = chain.node; anchorName = ''; }
    else if (chain.type === 'missing') throw new DslError(`link source references unknown '${path.join('.')}'`, ref.line, ref.col, 'semantic');
    else throw new DslError(`link source references unknown node '${path[0]}'`, ref.line, ref.col, 'semantic');
    return { source: owner, sourceAnchorNode: anchorNode, sourceAnchor: anchorName };
  }

  private resolveLinkTarget(ref: VerifyRef, scope: Scope, line: number): LinkTarget {
    if (ref.kind === 'at') {
      const x = this.ef(ref.x, scope, line); const y = this.ef(ref.y, scope, line); const z = this.ef(ref.z, scope, line);
      return { owner: null, anchorNode: null, anchor: '', point: new THREE.Vector3(x, y, z) };
    }
    if (ref.kind === 'ground') {
      const x = this.ef(ref.x, scope, line); const z = this.ef(ref.z, scope, line);
      return { owner: null, anchorNode: null, anchor: '', point: new THREE.Vector3(x, 0, z) };
    }
    if (ref.kind === 'scene') throw new DslError(`link target cannot be 'scene'`, ref.line, ref.col, 'semantic');
    const path = ref.path;
    const owner = findNode(scope, path[0]!) ?? null;
    const chain = resolveChain(path, scope, line);
    let anchorNode: SceneNode | null = owner; let anchorName = '';
    if (chain.type === 'anchor') { anchorNode = chain.node; anchorName = chain.anchor; }
    else if (chain.type === 'node') { anchorNode = chain.node; anchorName = ''; }
    else if (chain.type === 'missing') throw new DslError(`link target references unknown '${path.join('.')}'`, ref.line, ref.col, 'semantic');
    const orderingOwner = owner ?? anchorNode;
    return { owner: orderingOwner, anchorNode, anchor: anchorName };
  }

  private resolveLinkBar(ref: VerifyRef, scope: Scope, line: number): SceneNode {
    if (ref.kind === 'at') throw new DslError(`link_span bar must be a named node`, ref.line, ref.col, 'semantic');
    if (ref.kind === 'scene') throw new DslError(`link_span bar cannot be 'scene'`, ref.line, ref.col, 'semantic');
    if (ref.kind === 'ground') throw new DslError(`link_span bar cannot be 'ground(...)'`, ref.line, ref.col, 'semantic');
    const chain = resolveChain(ref.path, scope, line);
    const node = chain.type === 'anchor' || chain.type === 'node' ? chain.node : (findNode(scope, ref.path[0]!) ?? null);
    if (!node) throw new DslError(`link_span references unknown bar node '${ref.path[0]}'`, ref.line, ref.col, 'semantic');
    return node;
  }

  private makeScope(parent: Scope | undefined, material: string, fnEnv: FnEnv): Scope {
    const s: Scope = {
      vars: new Map<string, DslValue>(parent ? parent.vars : undefined),
      material,
      current: [],
      nodeRefs: new Map(),
      fnEnv,
    };
    if (parent) s.parentScope = parent;
    return s;
  }

  // ---- expression helpers (thread pure-fn env) ----
  private ev(e: Expr, scope: Scope): number { return evalExpr(e, scope.vars, scope.fnEnv); }
  private ef(e: Expr, scope: Scope, line: number): number { return evalFinite(e, scope.vars, line, scope.fnEnv); }

  private runBlock(stmts: Statement[], scope: Scope, output: SceneNode[]): void {
    for (const st of stmts) this.runStatement(st, scope, output);
  }

  private runStatement(st: Statement, scope: Scope, output: SceneNode[]): void {
    switch (st.kind) {
      case 'struct': return; // hoisted; no node
      case 'fn': return;     // hoisted; no node
      // B3D v5 `push listIdent expr`
      case 'push': { pushInScope(scope.vars, st.name, evalValue(st.expr, scope.vars, scope.fnEnv), st.line); return; }
      // B3D v5 `create mesh|surface|loft`
      case 'create': { this.runCreate(st, scope, output); return; }
      // B3D v5 `arch_span`
      case 'arch_span': { this.runArchSpan(st, scope, output); return; }
      case 'let': {
        const v = evalValue(st.expr, scope.vars, scope.fnEnv);
        scope.vars.set(st.name, cloneValue(applyType(st.type, v, `let ${st.name}`, st.line)));
        return;
      }
      case 'if': {
        if (truthy(this.ev(st.cond, scope))) this.runBlock(st.then, scope, output);
        else if (st.else) this.runBlock(st.else, scope, output);
        return;
      }
      case 'for': { this.runFor(st, scope, output); return; }
      case 'structCall': { this.runStructCall(st, scope, output); return; }
      case 'mat': {
        const base = this.materials.get(st.name) ?? { ...DEFAULT_MATERIAL };
        this.materials.set(st.name, this.applyMaterialParams(base, st.params, scope, st.line));
        return;
      }
      case 'material': {
        if (st.name !== 'default' && !this.materials.has(st.name)) {
          throw new DslError(`unknown material '${st.name}'`, st.line, st.col ?? 1, 'semantic');
        }
        scope.material = st.name;
        return;
      }
      case 'group': {
        const childScope = this.makeScope(scope, scope.material, scope.fnEnv);
        const group: GroupNode = {
          kind: 'group',
          matrix: new THREE.Matrix4(),
          material: this.materialFor(scope.material, [], scope, st.line),
          children: [],
          anchors: new Map(),
          anchorOrient: new Map(),
          ...(st.name === undefined ? {} : { name: st.name }),
        };
        if (st.name !== undefined) registerNode(scope, st.name, group);
        this.runBlock(st.body, childScope, group.children);
        output.push(group);
        this.bumpNode(group, st.line);
        scope.current = [group];
        return;
      }
      case 'primitive': {
        this.validateKeys(st.prim, st.params, st.line);
        const pp = this.primitiveParams(st.params, scope, st.line);
        const est = estimateTris(st.prim, pp, st.line);
        this.precheckTris(est, st.line);
        const geometry = buildPrimitive(st.prim, pp, st.line);
        this.addMesh(st.prim, geometry, st.params, scope, output, st.line);
        return;
      }
      case 'lathe': {
        this.validateKeys('lathe', st.params, st.line);
        const params = this.primitiveParams(st.params, scope, st.line);
        const collected = collectPoints(st.block, scope, 2);
        const points = collected.map((c) => {
          const r = c[0]!; const y = c[1]!;
          if (r < 0) throw new DslError(`lathe profile radius r must be >= 0`, st.line, 1, 'semantic');
          return new THREE.Vector2(r, y);
        });
        const segments = num(params, 'segments', 32);
        const arc = num(params, 'arc', 360);
        const segN = Math.max(3, Math.floor(segments));
        this.checkSegment('segments', segN, st.line);
        const est = Math.max(0, (points.length - 1)) * segN * 2;
        this.precheckTris(est, st.line);
        const geometry = new THREE.LatheGeometry(points, segN, 0, (arc * Math.PI) / 180);
        this.addMesh('lathe', geometry, st.params, scope, output, st.line);
        return;
      }
      case 'extrude': {
        this.validateKeys(st.flat ? 'profile' : 'extrude', st.params, st.line);
        const points = collectPoints(st.block, scope, 2).map((c) => ({ x: c[0]!, y: c[1]! }));
        const params = this.primitiveParams(st.params, scope, st.line);
        const est = estimateExtrudeTris(points.length, params, st.flat, st.line);
        this.precheckTris(est, st.line);
        const geometry = buildExtrude(points, params, st.flat, st.line);
        this.addMesh(st.flat ? 'profile' : 'extrude', geometry, st.params, scope, output, st.line);
        return;
      }
      // ---------------- B3D v3 tube ----------------
      case 'tube': {
        this.validateTubeKeys(st.params, st.line);
        const params = this.primitiveParams(st.params, scope, st.line);
        const pts = collectPoints(st.block, scope, 3);
        const vecs = sanitizeTubePoints(pts, st.line);
        const tubeParams = this.tubeParams(params);
        // degenerate guard: non-zero curve length
        const len = curveLength(vecs, tubeParams.closed);
        if (!(len > MIN_TUBE_LENGTH)) throw new DslError(`tube curve has zero length (need >= 2 distinct points spanning > ${MIN_TUBE_LENGTH})`, st.line, 1, 'semantic');
        this.checkSegment('tubularSegments', tubeParams.tubularSegments, st.line);
        this.checkSegment('radialSegments', tubeParams.radialSegments, st.line);
        const est = tubeParams.tubularSegments * tubeParams.radialSegments * 2;
        if (!Number.isFinite(est)) throw new DslError(`non-finite triangle estimate`, st.line, 1, 'semantic');
        if (est > MAX_TRIS_PER_NODE) throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE}); got ${est}`, st.line, 1, 'semantic');
        this.precheckTris(est, st.line);
        const geometry = buildTube(vecs, tubeParams, st.line);
        this.addMesh('tube', geometry, st.params, scope, output, st.line);
        return;
      }
      // ---------------- B3D v3 anchor + B3D v4 oriented anchors ----------------
      case 'anchor': {
        this.requireTargets(scope, 'anchor', st.line);
        const p = vec3(st.at, scope, st.line);
        const dir = st.dir ? vec3(st.dir, scope, st.line) : new THREE.Vector3(0, 1, 0);
        const up = st.up ? vec3(st.up, scope, st.line) : new THREE.Vector3(0, 0, 1);
        if (!(dir.lengthSq() > 1e-18)) throw new DslError(`anchor '${st.name}' has zero-length dir (need nonzero direction)`, st.line, 1, 'semantic');
        if (!(up.lengthSq() > 1e-18)) throw new DslError(`anchor '${st.name}' has zero-length up (need nonzero direction)`, st.line, 1, 'semantic');
        for (const n of scope.current) {
          n.anchors.set(st.name, p.clone());
          n.anchorOrient.set(st.name, { dir: dir.clone(), up: up.clone() });
          registerNodeAnchor(scope, n);
        }
        return;
      }
      // ---------------- B3D v3 verifiers (two-phase, non-destructive) ----------------
      case 'assert': {
        const expr = rewriteNodeProps(st.expr, scope, st.line);
        this.pending.push({ kind: 'assert', line: st.line, col: st.col, assertExpr: expr, assertVars: new Map(scope.vars), assertFnEnv: scope.fnEnv });
        return;
      }
      case 'verify_touch': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_touch', line: st.line, col: st.col, a: this.resolveRef(st.a, scope, st.line), b: this.resolveRef(st.b, scope, st.line), tol });
        return;
      }
      case 'verify_seated': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_seated', line: st.line, col: st.col, top: this.resolveRef(st.top, scope, st.line), base: this.resolveRef(st.base, scope, st.line), tol });
        return;
      }
      case 'verify_grounded': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_grounded', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line), tol });
        return;
      }
      case 'verify_apart': {
        const min = this.ef(st.min, scope, st.line);
        this.pending.push({ kind: 'verify_apart', line: st.line, col: st.col, a: this.resolveRef(st.a, scope, st.line), b: this.resolveRef(st.b, scope, st.line), min });
        return;
      }
      // ---------------- B3D v4 active kinematic assembly (captured Phase 1, applied Phase 2) ----------------
      case 'link': {
        const source = this.resolveLinkSource(st.source, scope, st.line);
        const target = this.resolveLinkTarget(st.target, scope, st.line);
        this.links.push({ kind: 'link', line: st.line, col: st.col, ...source, target, align: st.align });
        return;
      }
      case 'link_span': {
        const bar = this.resolveLinkBar(st.bar, scope, st.line);
        const a = this.resolveLinkTarget(st.a, scope, st.line);
        const b = this.resolveLinkTarget(st.b, scope, st.line);
        this.links.push({ kind: 'link_span', line: st.line, col: st.col, bar, a, b, axis: st.axis });
        return;
      }
      // ---------------- B3D v4 coherence verifiers (Phase 3 on settled world matrices) ----------------
      case 'verify_manifold': {
        this.pending.push({ kind: 'verify_manifold', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line) });
        return;
      }
      case 'verify_connected': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_connected', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line), tol });
        return;
      }
      case 'verify_mesh_apart': {
        const min = this.ef(st.min, scope, st.line);
        this.pending.push({ kind: 'verify_mesh_apart', line: st.line, col: st.col, a: this.resolveRef(st.a, scope, st.line), b: this.resolveRef(st.b, scope, st.line), min });
        return;
      }
      case 'verify_inside': {
        const margin = this.ef(st.margin, scope, st.line);
        this.pending.push({ kind: 'verify_inside', line: st.line, col: st.col, inner: this.resolveRef(st.inner, scope, st.line), outer: this.resolveRef(st.outer, scope, st.line), margin });
        return;
      }
      case 'verify_symmetric': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_symmetric', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line), axis: st.axis, tol });
        return;
      }
      case 'verify_upright': {
        const maxTilt = this.ef(st.maxTilt, scope, st.line);
        this.pending.push({ kind: 'verify_upright', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line), maxTilt });
        return;
      }
      case 'verify_no_duplicates': {
        const tol = this.ef(st.tol, scope, st.line);
        this.pending.push({ kind: 'verify_no_duplicates', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line), tol });
        return;
      }
      // ---- B3D v5.6e organic coherence verifiers ----
      case 'verify_single_component': {
        this.pending.push({ kind: 'verify_single_component', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line) });
        return;
      }
      case 'verify_no_self_intersect': {
        this.pending.push({ kind: 'verify_no_self_intersect', line: st.line, col: st.col, node: this.resolveRef(st.node, scope, st.line) });
        return;
      }
      // ---- transforms & organization ----
      case 'at': { this.requireTargets(scope, 'at', st.line); for (const n of scope.current) setPosition(n, vec3(st.v, scope, st.line)); return; }
      case 'rot': { this.requireTargets(scope, 'rot', st.line); for (const n of scope.current) setRotationDeg(n, vec3(st.v, scope, st.line)); return; }
      case 'scale': { this.requireTargets(scope, 'scale', st.line); for (const n of scope.current) setScale(n, vec3(st.v, scope, st.line)); return; }
      case 'mirror': { this.applyMirror(scope, output, st.axis, st.line); return; }
      case 'array': { this.applyArray(scope, output, this.ef(st.count, scope, st.line), vec3(st.offset, scope, st.line), st.line); return; }
      case 'radial': { this.applyRadial(scope, output, this.ef(st.count, scope, st.line), st.axis, st.line); return; }
      case 'subdivide': { this.applySubdivide(scope, this.ef(st.level, scope, st.line), st.line); return; }
      case 'sculpt': { this.applySculptCmd(scope, st, output); return; }
      case 'displace': {
        checkKeys(st.params, DISPLACE_KEYS, st.line);
        const strength = numParam(st.params, 'strength', scope, 0.1, st.line);
        const scale = numParam(st.params, 'scale', scope, 1, st.line);
        const seed = numParam(st.params, 'seed', scope, 0, st.line);
        this.applyVertex(scope, st.line, 'displace', (g) => applyDisplace(g, strength, scale, seed));
        return;
      }
      case 'deform': {
        checkKeys(st.params, DEFORM_KEYS, st.line);
        const type = enumParam(st.params, 'type', scope, 'twist', st.line) as DeformType;
        if (type !== 'taper' && type !== 'twist' && type !== 'bend') throw new DslError(`unknown deform type '${type}'`, st.line, 1, 'semantic');
        const axis = axisParam(st.params, 'axis', scope, 'y', st.line);
        const amount = numParam(st.params, 'amount', scope, 0, st.line);
        const dirRaw = enumParam(st.params, 'dir', scope, '', st.line);
        const dir = dirRaw === '' ? undefined : axisFromName(dirRaw, st.line);
        this.applyVertex(scope, st.line, 'deform', (g) => applyDeform(g, type, axis, amount, dir as DeformAxis | undefined));
        return;
      }
      case 'smooth': {
        const it = this.ef(st.iterations, scope, st.line);
        const mode = st.mode ?? 'laplacian';
        const lambda = st.lambda ? this.ef(st.lambda, scope, st.line) : 0.5;
        const mu = st.mu ? this.ef(st.mu, scope, st.line) : -0.53;
        this.applyVertex(scope, st.line, 'smooth', (g) => applySmooth(g, it, mode, lambda, mu)); return;
      }
      // ---- B3D v5.5 ----
      case 'sculpt_curve': { this.applySculptCurveCmd(scope, st); return; }
      case 'remesh': { this.applyRemeshCmd(scope, st, output); return; }
      case 'dyntopo': { this.applyDyntopoCmd(scope, st); return; }
    }
  }

  // ---------------- B3D v5 create mesh|surface|loft ----------------

// (block execution implemented as module-level helpers below the class)

  private runCreate(st: CreateStmt, scope: Scope, output: SceneNode[]): void {
    const line = st.line;
    const params = st.params;
    // check inline material keys
    const sdfKeys = V5_SDF_KEYS;
    for (const p of params) if (!MAT_KEYS.has(p.key) && !COMMON_KEYS.has(p.key) && !V5_CREATE_KEYS.has(p.key) && !(st.form === 'sdf' && sdfKeys.has(p.key))) throw new DslError(`unknown parameter '${p.key}' for 'create'`, line, 1, 'semantic');
    let geometry: THREE.BufferGeometry;
    if (st.form === 'mesh') {
      geometry = this.runCreateMesh(st, scope);
    } else if (st.form === 'surface') {
      geometry = this.runCreateSurface(st, scope);
    } else if (st.form === 'sdf') {
      geometry = this.runCreateSdf(st, scope);
    } else {
      geometry = this.runCreateLoft(st, scope);
    }
    const name = nameParam(params, scope);
    this.checkTotals(1, triangleCount(geometry), line);
    if (triangleCount(geometry) > MAX_TRIS_PER_NODE) { geometry.dispose(); throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE})`, line, 1, 'semantic'); }
    const node: MeshNode = {
      kind: 'mesh', geometry, matrix: new THREE.Matrix4(),
      material: this.materialFor(scope.material, params.filter((p) => !V5_CREATE_KEYS.has(p.key)), scope, line),
      anchors: new Map(), anchorOrient: new Map(),
      ...(name === undefined ? {} : { name }),
    };
    output.push(node);
    this.nodeCount++; this.totalTris += triangleCount(geometry);
    scope.current = [node];
    if (name !== undefined) registerNode(scope, name, node);
  }

  // ---------------- B3D v5.5 create sdf ----------------
  private runCreateSdf(st: CreateStmt, scope: Scope): THREE.BufferGeometry {
    const line = st.line; const params = st.params;
    const getNum = (key: string, dflt: number): number => {
      const p = params.find((x) => x.key === key); if (!p) return dflt;
      if (p.value.kind === 'expr') return this.ef(p.value.expr, scope, line);
      if (p.value.kind === 'bool') return p.value.value ? 1 : 0;
      throw new DslError(`expected numeric value for '${key}'`, line, 1, 'semantic');
    };
    const resolutionP = params.find((x) => x.key === 'resolution');
    const resolutionAuto = resolutionP !== undefined && resolutionP.value.kind === 'ident' && resolutionP.value.value === 'auto';
    const resolution = resolutionAuto ? 48 : getNum('resolution', 48);
    const voxelSize = getNum('voxelSize', NaN);
    const padding = getNum('padding', NaN);
    const smoothIters = Math.max(0, Math.floor(getNum('smoothIters', 3)));
    const accumK = getNum('smooth', 0);
    const blendParam = params.find((x) => x.key === 'blend');
    const defaultBlend = blendParam && (blendParam.value.kind === 'ident' || blendParam.value.kind === 'expr') ?
      ((blendParam.value.kind === 'ident' ? blendParam.value.value : (blendParam.value.expr.kind === 'var' ? blendParam.value.expr.name : 'union')) as 'union' | 'subtract' | 'intersect') : 'union';
    // bounds
    let bounds: SdfAABB | undefined;
    const boundsP = params.find((x) => x.key === 'bounds');
    if (boundsP && boundsP.value.kind !== 'ident') { // explicit 6-vec
      if (boundsP.value.kind !== 'vec' || boundsP.value.value.length !== 6) throw new DslError(`sdf bounds expects minX,minY,minZ,maxX,maxY,maxZ`, line, 1, 'semantic');
      const v = boundsP.value.value.map((e) => this.ef(e, scope, line));
      bounds = { min: [v[0]!, v[1]!, v[2]!], max: [v[3]!, v[4]!, v[5]!] };
    } // bounds:auto -> derive

    const child = this.makeScope(scope, scope.material, scope.fnEnv);
    const emitted = runSdfBlock(st.sdfBlock ?? [], child, this);
    const root = combineSdf(emitted, defaultBlend, accumK);
    if (!root) throw new DslError(`create sdf produced no SDF primitives`, line, 1, 'semantic');

    const aabb = sdfAABB(root);
    const pad = Number.isFinite(padding) ? padding : undefined;
    const smoothMargin = sdfTotalSmoothMargin(root);
    const nodeName = nameParam(params, scope);
    const report = extractSurfaceNetsWithReport((p) => sdfEval(root, p), aabb, {
      resolution: Number.isFinite(resolution) ? resolution : 48,
      ...(resolutionAuto ? { resolutionMode: 'auto' as const } : {}),
      ...(Number.isFinite(voxelSize) ? { voxelSize } : {}),
      ...(bounds ? { bounds } : {}),
      ...(pad !== undefined ? { padding: pad } : {}),
      smoothIters, smoothK: smoothMargin, maxSdfVoxels: MAX_SDF_VOXELS, line,
    }, line);

    const label = nodeName ?? 'create sdf';
    const intentionalPlaneCut = bounds !== undefined && sdfHasPlane(root);
    if (report.clippedFaces.length > 0 && !intentionalPlaneCut) {
      this.warnings.push(`create sdf '${label}' L${line}: geometry touched grid boundary on faces ${report.clippedFaces.join(',')}; the surface may be clipped (increase padding or expand bounds)`);
    }
    if (report.componentCount > 1) {
      this.warnings.push(`create sdf '${label}' L${line}: produced ${report.componentCount} disconnected surface islands; verify the SDF composition if a single solid was intended`);
    }
    const minFeature = sdfMinFeatureRadius(root);
    if (minFeature !== null && report.voxelSize > minFeature * 0.85) {
      this.warnings.push(`create sdf '${label}' L${line}: voxelSize=${report.voxelSize} exceeds 85% of the smallest feature radius ${minFeature}; fine features may be lost or merged (decrease voxelSize or use resolution:auto)`);
    }
    return report.geometry;
  }

  private runCreateMesh(st: CreateStmt, scope: Scope): THREE.BufferGeometry {
    const line = st.line;
    const verts: number[] = [];
    const tris: Tri[] = [];
    const child = this.makeScope(scope, scope.material, scope.fnEnv);
    const acc = { verts, tris, child };
    execCreateBlock(st.block, acc, this, line);
    if (verts.length / 3 > MAX_CREATE_VERTS) throw new DslError(`create mesh exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');
    // precheck tris before building
    if (tris.length > MAX_TRIS_PER_NODE) throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE})`, line, 1, 'semantic');
    return geometryFromRaw(verts, tris, line);
  }

  private runCreateSurface(st: CreateStmt, scope: Scope): THREE.BufferGeometry {
    const line = st.line;
    const uSegs = st.uSegs ? this.ef(st.uSegs, scope, line) : 0;
    const vSegs = st.vSegs ? this.ef(st.vSegs, scope, line) : 0;
    const uN = Math.floor(uSegs); const vN = Math.floor(vSegs);
    if (!(uN >= 1) || !(vN >= 1)) throw new DslError(`create surface uSegs/vSegs must be integers >= 1`, line, 1, 'semantic');
    if (!Number.isInteger(uSegs) || !Number.isInteger(vSegs)) throw new DslError(`create surface uSegs/vSegs must be integers`, line, 1, 'semantic');
    const uClosed = st.uClosed ?? false; const vClosed = st.vClosed ?? false;
    const capStart = st.capStart ?? false; const capEnd = st.capEnd ?? false;
    const nu = uClosed ? uN : uN + 1; const nv = vClosed ? vN : vN + 1;
    if (nu * nv > MAX_CREATE_VERTS) throw new DslError(`create surface exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');
    // triangle estimate before allocation
    const cells = (uClosed ? uN : uN) * (vClosed ? vN : vN) + (vClosed ? 0 : (nu)) + (capStart && !vClosed ? nu : 0) + (capEnd && !vClosed ? nu : 0);
    this.precheckTris(Math.max(0, cells * 2), line);

    const grid: number[][] = [];
    for (let iv = 0; iv < nv; iv++) {
      for (let iu = 0; iu < nu; iu++) {
        const u = iu / uN; const v = iv / vN;
        const child = this.makeScope(scope, scope.material, scope.fnEnv);
        child.vars.set('iu', dnum(iu)); child.vars.set('iv', dnum(iv));
        child.vars.set('u', dnum(u)); child.vars.set('v', dnum(v));
        const p = evalSurfaceCell(st.block, child, line);
        grid.push([p[0], p[1], p[2]]);
      }
    }
    return buildSurfaceGeometry(grid, { uSegs: uN, vSegs: vN, uClosed, vClosed, capStart, capEnd, line });
  }

  private runCreateLoft(st: CreateStmt, scope: Scope): THREE.BufferGeometry {
    const line = st.line;
    const uClosed = st.uClosed ?? true; const capStart = st.capStart ?? false; const capEnd = st.capEnd ?? false;
    const rings: number[][][] = [];
    const child = this.makeScope(scope, scope.material, scope.fnEnv);
    execLoftBlock(st.block, child, this, rings, line);
    return buildLoftGeometry(rings, { uClosed, capStart, capEnd, line });
  }

  // ---------------- B3D v5 arch_span ----------------

  private runArchSpan(st: ArchSpanStmt, scope: Scope, output: SceneNode[]): void {
    const line = st.line; const col = st.col;
    const ownerA = this.resolveLinkTarget(st.from, scope, line);
    const ownerB = this.resolveLinkTarget(st.to, scope, line);
    const rise = st.rise ? this.ef(st.rise, scope, line) : undefined;
    const radius = this.ef(st.radius, scope, line);
    const up = st.up ? vec3(st.up, scope, line) : new THREE.Vector3(0, 1, 0);
    const segments = st.segments; const radialSegments = st.radialSegments;
    const est = segments * radialSegments * 2;
    this.precheckTris(est, line);
    // placeholder geometry; rebuilt in Phase 2 after owners settle
    const placeholder = new THREE.BufferGeometry();
    placeholder.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 1, 0, 1, 0, 0], 3));
    placeholder.setIndex([0, 1, 2]);
    const name = nameParam(st.params, scope);
    const node: MeshNode = {
      kind: 'mesh', geometry: placeholder, matrix: new THREE.Matrix4(),
      material: this.materialFor(scope.material, st.params.filter((p) => !V5_CREATE_KEYS.has(p.key)), scope, line),
      anchors: new Map(), anchorOrient: new Map(),
      ...(name === undefined ? {} : { name }),
    };
    output.push(node);
    this.nodeCount++; this.totalTris += est; // reconciled in Phase 2
    scope.current = [node];
    if (name !== undefined) registerNode(scope, name, node);
    this.archs.push({ kind: 'arch_span', node, ownerA, ownerB, shape: st.shape, rise, radius, segments, radialSegments, up, pin: st.pin, line, col });
  }

  /** Phase-2 apply arch_span after links settle. */
  private applyArchSpan(rec: ArchRecord): void {
    const A = targetPointWorld(rec.ownerA);
    const B = targetPointWorld(rec.ownerB);
    const d = B.clone().sub(A); const L = d.length();
    if (!(L >= 1e-6)) throw new DslError(`arch_span chord ||B-A|| < 1e-6 (got ${L})`, rec.line, rec.col, 'semantic');
    const up = rec.up;
    if (!(up.lengthSq() > 1e-18)) throw new DslError(`arch_span 'up' has zero length`, rec.line, rec.col, 'semantic');
    const Un = up.clone().normalize();
    const fwd = d.clone().multiplyScalar(1 / L);
    const crossFU = new THREE.Vector3().crossVectors(fwd, Un);
    if (crossFU.length() < 1e-9) throw new DslError(`arch_span (B-A) is collinear with up`, rec.line, rec.col, 'semantic');
    const eUp = Un.clone().sub(fwd.clone().multiplyScalar(Un.dot(fwd))).normalize();
    const mid = A.clone().add(B).multiplyScalar(0.5);
    const centerline = archCenterline(A, B, fwd, eUp, mid, L, rec);
    // pinning
    if (rec.pin === 'ground') {
      if (Math.abs(A.y) > 0.02 || Math.abs(B.y) > 0.02) throw new DslError(`arch_span pin:ground requires both settled endpoints |y| <= 0.02 (got A.y=${A.y}, B.y=${B.y})`, rec.line, rec.col, 'semantic');
    }
    const geom = buildTube(centerline, { radius: rec.radius, radiusEnd: rec.radius, radialSegments: rec.radialSegments, tubularSegments: rec.segments, closed: false }, rec.line);
    if (rec.node.kind === 'mesh') { const old = rec.node.geometry; rec.node.geometry = geom; old.dispose(); }
    rec.node.matrix.identity(); // arch built in world space
    // connectivity for verify_connected
    this.recordLinked(rec.ownerA.owner, rec.node);
    this.recordLinked(rec.ownerB.owner, rec.node);
    if (rec.ownerA.owner && rec.ownerB.owner) this.recordLinked(rec.ownerA.owner, rec.ownerB.owner);
  }

  // ---------------- B3D v2: for ----------------
  private runFor(st: Extract<Statement, { kind: 'for' }>, scope: Scope, output: SceneNode[]): void {
    const line = st.line; const col = st.col;
    const start = this.ef(st.start, scope, line);
    const end = this.ef(st.end, scope, line);
    const step = st.step ? this.ef(st.step, scope, line) : 1;
    if (step === 0) throw new DslError(`for step must not be 0`, line, col, 'semantic');
    const values = boundedRange(start, end, step, st.inclusive, line, col); // cap MAX_LOOP_ITERS before any work

    // algorithmic sculpting loop? body only let/if/for + sculpt/displace/deform/smooth, on current mesh(es)
    const sculpting = isSculptingLoop(st.body) && scope.current.length > 0 && scope.current.every((n) => n.kind === 'mesh');

    if (sculpting) {
      const saved = scope.current.slice();
      try {
        for (const v of values) {
          const child = this.makeScope(scope, scope.material, scope.fnEnv);
          child.current = saved.slice();      // pin active mesh across iterations
          child.vars.set(st.name, dnum(v));
          this.runBlock(st.body, child, output); // classifier guarantees no output
        }
      } finally { scope.current = saved; }
      return;
    }

    // scene-spawning loop
    const savedCurrent = scope.current.slice();
    const outStart = output.length;
    for (const v of values) {
      const child = this.makeScope(scope, scope.material, scope.fnEnv);
      child.current = savedCurrent.slice();
      child.vars.set(st.name, dnum(v));
      this.runBlock(st.body, child, output);
    }
    // Q4: after scene-spawning `for`, current = all nodes created across iterations ([] if 0)
    scope.current = output.slice(outStart);
  }

  // ---------------- B3D v2: struct ----------------
  private runStructCall(st: Extract<Statement, { kind: 'structCall' }>, scope: Scope, output: SceneNode[]): void {
    const line = st.line; const col = st.col;
    const def = this.structs.get(st.name);
    if (!def) throw new DslError(`unknown struct '${st.name}'`, line, col, 'semantic');
    if (this.callDepth >= MAX_CALL_DEPTH) {
      throw new DslError(`struct call depth exceeded MAX_CALL_DEPTH=${MAX_CALL_DEPTH} at '${st.name}'`, line, col, 'semantic');
    }

    // evaluate explicit args in caller scope
    const explicit = new Map<string, DslValue>();
    let posIdx = 0; let sawNamed = false;
    for (const arg of st.args as CallArg[]) {
      if (arg.kind === 'pos') {
        if (sawNamed) throw new DslError(`positional argument after named argument in call to '${st.name}'`, line, col, 'semantic');
        if (posIdx >= def.params.length) throw new DslError(`too many arguments for struct '${st.name}' (${def.params.length} params)`, line, col, 'semantic');
        const pname = def.params[posIdx]!.name;
        if (explicit.has(pname)) throw new DslError(`duplicate argument '${pname}' for struct '${st.name}'`, line, col, 'semantic');
        explicit.set(pname, evalValue(arg.expr, scope.vars, scope.fnEnv));
        posIdx++;
      } else {
        sawNamed = true;
        if (!def.params.some((p) => p.name === arg.name)) throw new DslError(`unknown parameter '${arg.name}' for struct '${st.name}'`, arg.line, arg.col, 'semantic');
        if (explicit.has(arg.name)) throw new DslError(`duplicate argument '${arg.name}' for struct '${st.name}'`, arg.line, arg.col, 'semantic');
        explicit.set(arg.name, evalValue(arg.expr, scope.vars, scope.fnEnv));
      }
    }

    const group: GroupNode = {
      kind: 'group',
      matrix: new THREE.Matrix4(),
      material: this.materialFor(scope.material, [], scope, line),
      children: [],
      anchors: new Map(),
      anchorOrient: new Map(),
      name: st.instanceName ?? st.name,
    };
    registerNode(scope, group.name!, group);

    const child = this.makeScope(scope, scope.material, scope.fnEnv);
    // bind params left-to-right; defaults see caller vars + earlier bound params
    for (const p of def.params) {
      if (explicit.has(p.name)) { child.vars.set(p.name, cloneValue(applyType(p.type, explicit.get(p.name)!, `struct '${st.name}' param '${p.name}'`, p.line))); continue; }
      if (p.default !== undefined) { child.vars.set(p.name, cloneValue(applyType(p.type, evalValue(p.default, child.vars, scope.fnEnv), `struct '${st.name}' param '${p.name}'`, p.line))); continue; }
      throw new DslError(`missing required argument '${p.name}' for struct '${st.name}'`, line, col, 'semantic');
    }

    this.callDepth++;
    try {
      this.runBlock(def.body, child, group.children);
    } finally { this.callDepth--; }

    output.push(group);
    this.bumpNode(group, line);
    scope.current = [group];
  }

  // ---------------- node creation + caps ----------------
  private addMesh(prim: PrimKind | string, geometry: THREE.BufferGeometry, params: Param[], scope: Scope, output: SceneNode[], line: number): void {
    const tris = triangleCount(geometry);
    if (tris > MAX_TRIS_PER_NODE) { geometry.dispose(); throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE}); got ${tris}`, line, 1, 'semantic'); }
    // total cap before adding
    this.checkTotals(1, tris, line);
    const name = nameParam(params, scope);
    const node: MeshNode = {
      kind: 'mesh',
      geometry,
      matrix: new THREE.Matrix4(),
      material: this.materialFor(scope.material, params, scope, line),
      anchors: new Map(),
      anchorOrient: new Map(),
      ...(name === undefined ? {} : { name }),
    };
    void prim;
    output.push(node);
    this.nodeCount++; this.totalTris += tris;
    scope.current = [node];
    if (name !== undefined) registerNode(scope, name, node);
  }

  private bumpNode(_node: SceneNode, line: number): void {
    this.checkTotals(1, 0, line);
    this.nodeCount++;
  }

  private checkTotals(addNodes: number, addTris: number, line: number): void {
    if (this.nodeCount + addNodes > MAX_SCENE_NODES) {
      throw new DslError(`scene node count would exceed MAX_SCENE_NODES=${MAX_SCENE_NODES}`, line, 1, 'semantic');
    }
    if (this.totalTris + addTris > MAX_TOTAL_TRIS) {
      throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
    }
  }

  private precheckTris(est: number, line: number): void {
    if (!Number.isFinite(est)) throw new DslError(`non-finite triangle estimate`, line, 1, 'semantic');
    if (this.totalTris + est > MAX_TOTAL_TRIS) {
      throw new DslError(`would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS} (estimated +${est})`, line, 1, 'semantic');
    }
  }

  private checkSegment(key: string, value: number, line: number): void {
    if (!Number.isFinite(value) || value < 0 || value > MAX_SEGMENT) {
      throw new DslError(`'${key}' must be 0..${MAX_SEGMENT}, got ${value}`, line, 1, 'semantic');
    }
  }

  // ---------------- materials ----------------
  private materialFor(scopeMaterial: string, params: Param[], scope: Scope, line: number): MaterialSpec {
    const name = nameFromParams(params, 'material', scope, scopeMaterial);
    const base = this.materials.get(name) ?? this.materials.get('default') ?? { ...DEFAULT_MATERIAL };
    if (!this.materials.has(name) && name !== 'default' && name !== scopeMaterial) {
      throw new DslError(`unknown material '${name}'`, line, 1, 'semantic');
    }
    return this.applyMaterialParams({ ...base }, params.filter((p) => MAT_KEYS.has(p.key)), scope, line);
  }

  private applyMaterialParams(base: MaterialSpec, params: Param[], scope: Scope, line: number): MaterialSpec {
    const out: MaterialSpec = { ...base };
    let hasEmissive = false; let hasIntensity = false;
    for (const p of params) if (p.key === 'emissive') hasEmissive = true;
    for (const p of params) if (p.key === 'emissiveIntensity') hasIntensity = true;
    for (const p of params) {
      if (p.key === 'color') { out.color = colorValue(p, scope, line); }
      else if (p.key === 'roughness') { out.roughness = clamp01(numValue(p, scope, line)); }
      else if (p.key === 'metalness') { out.metalness = clamp01(numValue(p, scope, line)); }
      else if (p.key === 'opacity') { out.opacity = clamp01(numValue(p, scope, line)); }
      else if (p.key === 'emissive') { out.emissive = emissiveValue(p, scope, line); }
      else if (p.key === 'emissiveIntensity') { out.emissiveIntensity = clamp(0, numValue(p, scope, line), 10); }
    }
    // default intensity 1.0 when emissive is given in this call and no explicit intensity
    if (hasEmissive && !hasIntensity) out.emissiveIntensity = 1.0;
    return out;
  }

  // ---- modifiers ----
  private requireTargets(scope: Scope, what: string, line: number): void {
    if (scope.current.length === 0) throw new DslError(`'${what}' has no current node`, line, 1, 'semantic');
  }

  private requireMesh(scope: Scope, what: string, line: number): void {
    this.requireTargets(scope, what, line);
    for (const n of scope.current) {
      if (n.kind !== 'mesh') throw new DslError(`cannot apply '${what}' to group${n.name ? ` '${n.name}'` : ''}; vertex modifiers require a mesh node`, line, 1, 'semantic');
    }
  }

  private applyVertex(scope: Scope, line: number, what: string, fn: (g: THREE.BufferGeometry) => void): void {
    this.requireMesh(scope, what, line);
    for (const n of scope.current) { if (n.kind === 'mesh') fn(n.geometry); }
  }

  private applySculptCmd(scope: Scope, st: Extract<Statement, { kind: 'sculpt' }>, _output: SceneNode[]): void {
    checkKeys(st.params, SCULPT_KEYS, st.line);
    this.requireMesh(scope, 'sculpt', st.line);
    const opts = this.sculptOpts(st.params, scope, st.line);
    let moved = 0;
    const nodeName = scope.current.length === 1 ? scope.current[0]!.name : undefined;
    for (const n of scope.current) {
      if (n.kind !== 'mesh') continue;
      // B3D v5.5 dyntopo: local adaptive refinement before brush displacement
      this.applyDyntopoForBrush(n, opts.at, opts.radius, opts.mode, st.line);
      moved += applySculpt(n.geometry, opts);
    }
    const rec: SculptRecord = { line: st.line, col: st.col ?? 1, moved, ...(nodeName === undefined ? {} : { node: nodeName }) };
    this.sculpts.push(rec);
    if (moved === 0) {
      this.warnings.push(`sculpt at L${st.line}:C${rec.col} moved 0 vertices (out of range)`);
    }
  }

  private applySubdivide(scope: Scope, level: number, line: number): void {
    this.requireMesh(scope, 'subdivide', line);
    const lvl = Math.floor(level);
    if (lvl < 1 || lvl > 3) throw new DslError(`subdivide level must be 1..3, got ${level}`, line, 1, 'semantic');
    for (const n of scope.current) {
      if (n.kind !== 'mesh') continue;
      const before = triangleCount(n.geometry);
      const predicted = before * Math.pow(4, lvl);
      if (this.totalTris - before + predicted > MAX_TOTAL_TRIS) {
        throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
      }
      const next = subdivide(n.geometry, lvl, line);
      n.geometry.dispose();
      n.geometry = next;
      const after = triangleCount(n.geometry);
      this.totalTris += (after - before);
    }
    if (this.nodeCount > MAX_SCENE_NODES) throw new DslError(`scene node count would exceed MAX_SCENE_NODES=${MAX_SCENE_NODES}`, line, 1, 'semantic');
    if (this.totalTris > MAX_TOTAL_TRIS) throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
  }

  private sculptOpts(params: Param[], scope: Scope, line: number): {
    mode: SculptMode; at: THREE.Vector3; radius: number; strength: number; falloff: Falloff; dir?: THREE.Vector3; symmetry?: SymmetryAxis; clamp?: boolean;
  } {
    const mode = enumParam(params, 'mode', scope, 'push', line) as SculptMode;
    if (!SCULPT_MODES.has(mode)) throw new DslError(`unknown sculpt mode '${mode}'`, line, 1, 'semantic');
    const atP = findParam(params, 'at');
    if (!atP) throw new DslError(`sculpt requires at:x,y,z`, line, 1, 'semantic');
    const at = vec3Param(atP, scope, line, scope.fnEnv);
    const radius = numParam(params, 'radius', scope, 1, line);
    const strength = numParam(params, 'strength', scope, 1, line);
    const falloff = enumParam(params, 'falloff', scope, 'smooth', line) as Falloff;
    if (falloff !== 'smooth' && falloff !== 'linear') throw new DslError(`unknown falloff '${falloff}'`, line, 1, 'semantic');
    if (radius <= 0) throw new DslError(`sculpt radius must be > 0`, line, 1, 'semantic');
    // B3D v5.5 dir (grab/snake_hook/crease) + symmetry
    const dirP = findParam(params, 'dir');
    let dir: THREE.Vector3 | undefined;
    if (dirP) { dir = vec3Param(dirP, scope, line, scope.fnEnv); if (dir.lengthSq() < 1e-18) throw new DslError(`sculpt dir must be nonzero`, line, 1, 'semantic'); }
    if ((mode === 'grab' || mode === 'snake_hook') && !dir) throw new DslError(`sculpt mode:${mode} requires dir:vec3|dx,dy,dz`, line, 1, 'semantic');
    const symmetry = enumParam(params, 'symmetry', scope, '', line);
    const sym = symmetry === 'x' || symmetry === 'y' || symmetry === 'z' ? symmetry : undefined;
    const clampP = findParam(params, 'clamp');
    const clamp = clampP ? !(clampP.value.kind === 'bool' && clampP.value.value === false) : true;
    const out: { mode: SculptMode; at: THREE.Vector3; radius: number; strength: number; falloff: Falloff; dir?: THREE.Vector3; symmetry?: SymmetryAxis; clamp?: boolean } = { mode, at, radius, strength, falloff, clamp };
    if (dir) out.dir = dir;
    if (sym) out.symmetry = sym;
    return out;
  }

  // ---- copy expansion (mirror/array/radial; multiplicative in source order) ----
  private applyMirror(scope: Scope, output: SceneNode[], axis: Axis, line: number): void {
    this.requireTargets(scope, 'mirror', line);
    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const current = [...scope.current];
    const clones: SceneNode[] = [];
    const F = mirrorMatrix(axisIdx);
    // pre-check counts before allocating clones
    let extraNodes = 0; let extraTris = 0;
    for (const n of current) { extraNodes += countAllNodes(n); extraTris += countAllTris(n); }
    this.checkTotals(extraNodes, extraTris, line);
    for (const n of current) {
      const M = n.matrix.clone();
      const cloneMatrix = F.clone().multiply(M).multiply(F); // F * M * F  (det +1)
      const clone = cloneNode(n, cloneMatrix);
      // mirror anchors on clone (local-space reflection) + oriented dir/up
      if (clone.kind === 'mesh' || clone.kind === 'group') {
        for (const [k, v] of clone.anchors) clone.anchors.set(k, mirrorVec(v.clone(), axisIdx));
        for (const [k, o] of clone.anchorOrient) clone.anchorOrient.set(k, { dir: mirrorVec(o.dir.clone(), axisIdx), up: mirrorVec(o.up.clone(), axisIdx) });
      }
      if (n.kind === 'mesh' && clone.kind === 'mesh') { clone.geometry.dispose(); clone.geometry = mirrorGeometry(n.geometry, axisIdx); }
      // mirror on mesh re-derives geometry; tris unchanged count, node count same
      this.nodeCount += countAllNodes(clone); this.totalTris += countAllTris(clone);
      output.push(clone); clones.push(clone);
    }
    scope.current = [...current, ...clones];
  }

  private applyArray(scope: Scope, output: SceneNode[], count: number, offset: THREE.Vector3, line: number): void {
    this.requireTargets(scope, 'array', line);
    const N = Math.floor(count);
    if (N < 1) throw new DslError(`array count must be >= 1`, line, 1, 'semantic');
    const current = [...scope.current];
    const extraCount = N - 1;
    // pre-check total before cloning
    let perNodes = 0; let perTris = 0;
    for (const n of current) { perNodes += countAllNodes(n); perTris += countAllTris(n); }
    this.checkTotals(perNodes * extraCount, perTris * extraCount, line);
    const clones: SceneNode[] = [];
    for (const n of current) {
      const M = n.matrix.clone();
      for (let i = 1; i < N; i++) {
        const T = new THREE.Matrix4().makeTranslation(offset.x * i, offset.y * i, offset.z * i);
        const clone = cloneNode(n, T.clone().multiply(M)); // T * M (offset in parent space)
        this.nodeCount += countAllNodes(clone); this.totalTris += countAllTris(clone);
        output.push(clone); clones.push(clone);
      }
    }
    scope.current = [...current, ...clones];
  }

  private applyRadial(scope: Scope, output: SceneNode[], count: number, axis: Axis, line: number): void {
    this.requireTargets(scope, 'radial', line);
    const N = Math.floor(count);
    if (N < 1) throw new DslError(`radial count must be >= 1`, line, 1, 'semantic');
    const current = [...scope.current];
    const extraCount = N - 1;
    let perNodes = 0; let perTris = 0;
    for (const n of current) { perNodes += countAllNodes(n); perTris += countAllTris(n); }
    this.checkTotals(perNodes * extraCount, perTris * extraCount, line);
    const clones: SceneNode[] = [];
    const ax = axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    for (const n of current) {
      const M = n.matrix.clone();
      for (let i = 1; i < N; i++) {
        const R = new THREE.Matrix4().makeRotationAxis(ax, (i * 2 * Math.PI) / N);
        const clone = cloneNode(n, R.clone().multiply(M));
        this.nodeCount += countAllNodes(clone); this.totalTris += countAllTris(clone);
        output.push(clone); clones.push(clone);
      }
    }
    scope.current = [...current, ...clones];
  }

  // ---------------- B3D v5.5 sculpt_curve / remesh / dyntopo ----------------

  /** dyntopo local refinement before a brush stroke. */
  private applyDyntopoForBrush(n: MeshNode, center: THREE.Vector3, radius: number, mode: SculptMode, line: number): void {
    const d = n.dyntopo; if (!d || !d.enable) return;
    const remeshState: RemeshDyntopoState = { enable: true, method: d.method, mode: d.mode, detail: d.detail, ...(d.resolution !== undefined ? { resolution: d.resolution } : {}) };
    const brushRadius = (mode === 'snake_hook') ? radius : radius;
    const L = dyntopoTargetLength(remeshState, brushRadius);
    const before = triangleCount(n.geometry);
    refineLocalBotschKobbelt(n.geometry, center, radius, L, d.method, line);
    const after = triangleCount(n.geometry);
    this.totalTris += (after - before);
    if (this.totalTris > MAX_TOTAL_TRIS) throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
  }

  /** B3D v5.5 `sculpt_curve` / `sculpt_stroke`. */
  private applySculptCurveCmd(scope: Scope, st: Extract<Statement, { kind: 'sculpt_curve' }>): void {
    const line = st.line; const params = st.params;
    this.requireMesh(scope, 'sculpt_curve', line);
    checkKeys(params, SCULPT_CURVE_KEYS, line);
    const mode = (enumParam(params, 'mode', scope, 'draw', line) as SculptMode);
    if (!SCULPT_MODES.has(mode)) throw new DslError(`unknown sculpt mode '${mode}'`, line, 1, 'semantic');
    // points: list of vec3
    const pp = findParam(params, 'points'); if (!pp) throw new DslError(`sculpt_curve requires points:list_of_vec3`, line, 1, 'semantic');
    const ptsExpr = pp.value.kind === 'expr' ? pp.value.expr : { kind: 'num' as const, value: 0 };
    const list = asList(evalValue(ptsExpr, scope.vars, scope.fnEnv), 'sculpt_curve points', line);
    if (list.length < 2) throw new DslError(`sculpt_curve requires >= 2 vec3 points, got ${list.length}`, line, 1, 'semantic');
    const points: THREE.Vector3[] = list.map((it, i) => { const v = asVec3(it, `sculpt_curve points[${i}]`, line); return new THREE.Vector3(v[0], v[1], v[2]); });
    const radius = numParam(params, 'radius', scope, 1, line); if (radius <= 0) throw new DslError(`sculpt_curve radius must be > 0`, line, 1, 'semantic');
    const strength = numParam(params, 'strength', scope, 1, line);
    const falloff = enumParam(params, 'falloff', scope, 'smooth', line) as Falloff;
    if (falloff !== 'smooth' && falloff !== 'linear') throw new DslError(`unknown falloff '${falloff}'`, line, 1, 'semantic');
    const symmetry = enumParam(params, 'symmetry', scope, '', line);
    const sym = symmetry === 'x' || symmetry === 'y' || symmetry === 'z' ? symmetry : undefined;
    // B3D v5.6e clamp + accumulate
    const clampP = findParam(params, 'clamp');
    const clamp = clampP ? !(clampP.value.kind === 'bool' && clampP.value.value === false) : true;
    const accP = findParam(params, 'accumulate');
    const accumulate = accP ? (accP.value.kind === 'bool' ? accP.value.value : numParam(params, 'accumulate', scope, 0, line) !== 0) : false;
    // curve
    const curve = new THREE.CatmullRomCurve3(points.map((p) => p.clone()), false);
    const curveLen = curve.getLength();
    // zero-length curve guard BEFORE sampling tangents
    if (!(curveLen > 1e-6)) throw new DslError(`sculpt_curve curve has zero length`, line, 1, 'semantic');
    let steps = Math.max(12, Math.ceil(curveLen / (radius * 0.35)));
    const sp = findParam(params, 'steps'); if (sp) { const sv = numParam(params, 'steps', scope, steps, line); steps = Math.max(1, Math.floor(sv)); }
    if (steps > MAX_STROKE_STEPS) steps = MAX_STROKE_STEPS;
    // dir param for grab/snake_hook/crease override
    const dirP = findParam(params, 'dir'); let extraDir: THREE.Vector3 | undefined;
    if (dirP) { const v = vec3Param(dirP, scope, line, scope.fnEnv); if (v.lengthSq() > 1e-18) extraDir = v; }

    const nodeName = scope.current.length === 1 ? scope.current[0]!.name : undefined;
    let moved = 0;
    for (const n of scope.current) {
      if (n.kind !== 'mesh') continue;
      moved += this.sculptCurveOnMesh(n, curve, curveLen, steps, mode, radius, strength, falloff, sym, extraDir, clamp, accumulate, line);
    }
    const rec: SculptRecord = { line, col: st.col ?? 1, moved, ...(nodeName === undefined ? {} : { node: nodeName }) };
    this.sculpts.push(rec);
    if (moved === 0) this.warnings.push(`sculpt at L${line}:C${rec.col} moved 0 vertices (out of range)`);
  }

  private sculptCurveOnMesh(n: MeshNode, curve: THREE.CatmullRomCurve3, curveLen: number, steps: number, mode: SculptMode, radius: number, strength: number, falloff: Falloff, sym: SymmetryAxis | undefined, extraDir: THREE.Vector3 | undefined, clamp: boolean, accumulate: boolean, line: number): number {
    let moved = 0;
    // B3D v5.6e overlap normalization (accumulate=false): reduce per-step strength by curve overlap
    const stepSpacing = curveLen / Math.max(1, steps - 1);
    const overlap = Math.min(steps, Math.max(1, (2 * radius) / Math.max(1e-6, stepSpacing)));
    const effStrength = accumulate ? strength : strength / overlap;
    // when dyntopo is disabled, build the base TriangleBVH ONCE before the step loop and project samples onto it
    const dynEnabled = n.dyntopo?.enable === true;
    const baseBvh = dynEnabled ? null : buildTriangleBVH(localWorldTris(n.geometry));
    for (let k = 0; k < steps; k++) {
      const t = steps === 1 ? 0 : k / (steps - 1);
      const sample = curve.getPointAt(t);
      const tangent = curve.getTangentAt(t);
      if (tangent.lengthSq() > 1e-12) tangent.normalize();
      // rebuild local BVH from current mesh when dyntopo refines; else project onto the stable base BVH
      const bvh = dynEnabled ? buildTriangleBVH(localWorldTris(n.geometry)) : baseBvh!;
      // closest point + face normal on mesh TriangleBVH (O(log T); no per-triangle BVH)
      const hit = closestTriangleOnBvh(sample, bvh);
      const P = hit.point; const nrm = hit.normal;
      // local tangent dir for directional brushes: curve tangent re-projected perp to surface normal
      let dir = extraDir ? extraDir.clone() : tangent.clone();
      // project tangent perp to normal
      dir.sub(nrm.clone().multiplyScalar(dir.dot(nrm)));
      if (dir.lengthSq() < 1e-12) dir = tangent.clone();
      dir.normalize();
      // dyntopo refinement before brush
      this.applyDyntopoForBrush(n, P, radius, mode, line);
      moved += applySculpt(n.geometry, { mode, at: P.clone(), radius, strength: effStrength, falloff, dir, clamp, ...(sym ? { symmetry: sym } : {}) });
    }
    return moved;
  }

  /** B3D v5.5 `remesh`. */
  private applyRemeshCmd(scope: Scope, st: Extract<Statement, { kind: 'remesh' }>, output: SceneNode[]): void {
    const line = st.line; const params = st.params; checkKeys(params, REMESH_KEYS, line);
    this.requireTargets(scope, 'remesh', line);
    const mode = enumParam(params, 'mode', scope, 'isotropic', line);
    if (mode !== 'isotropic' && mode !== 'voxel') throw new DslError(`remesh mode must be isotropic|voxel, got '${mode}'`, line, 1, 'semantic');
    const current = [...scope.current];
    if (mode === 'voxel') {
      const voxelSize = numParam(params, 'voxelSize', scope, 0.1, line); if (voxelSize <= 0) throw new DslError(`remesh voxelSize must be > 0`, line, 1, 'semantic');
      const smoothIters = Math.max(0, Math.floor(numParam(params, 'smoothIters', scope, 3, line)));
      const smooth = Math.max(0, numParam(params, 'smooth', scope, 0, line));
      // gather triangles in first-root local space; multi-mesh welding
      const triSets: WorldTri[][] = [];
      const firstRoot = current[0]; const invFirst = firstRoot ? worldMatrix(firstRoot).clone().invert() : new THREE.Matrix4();
      for (const n of current) { for (const m of collectMeshes(n)) { triSets.push(meshWorldTriangles(m, worldMatrix(m).clone().multiply(invFirst))); } }
      const totalBefore = totalMeshTris(current);
      const geometry = remeshVoxel(triSets, { voxelSize, smoothIters, smooth, line });
      this.finishRemesh(scope, current, geometry, totalBefore, line, output);
    } else { // isotropic
      const targetLength = numParam(params, 'targetLength', scope, 0.1, line); if (targetLength <= 0) throw new DslError(`remesh targetLength must be > 0`, line, 1, 'semantic');
      const iterations = Math.max(1, Math.floor(numParam(params, 'iterations', scope, 4, line)));
      const projectP = params.find((p) => p.key === 'project'); const project = !(projectP && projectP.value.kind === 'bool' && projectP.value.value === false);
      for (const n of current) {
        if (n.kind === 'mesh') { const before = triangleCount(n.geometry); const next = remeshIsotropic(n.geometry, { targetLength, iterations, project, line }); n.geometry.dispose(); n.geometry = next; this.totalTris += triangleCount(next) - before; }
      }
      if (this.totalTris > MAX_TOTAL_TRIS) throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
      return;
    }
  }

  private finishRemesh(scope: Scope, current: SceneNode[], geometry: THREE.BufferGeometry, totalBefore: number, line: number, output: SceneNode[]): void {
    // multi-mesh welding: replace with single unified watertight mesh node
    const first = current[0];
    const matrix = first ? first.matrix.clone() : new THREE.Matrix4();
    const name = first && first.name !== undefined ? first.name : undefined;
    const material = first ? { ...first.material } : { ...DEFAULT_MATERIAL };
    // dispose old meshes + remove originals from output
    for (const n of current) { for (const m of collectMeshes(n)) { if (m.kind === 'mesh') m.geometry.dispose(); } }
    for (const n of current) { const i = output.indexOf(n); if (i >= 0) output.splice(i, 1); }
    const unified: MeshNode = { kind: 'mesh', geometry, matrix, material, anchors: new Map(), anchorOrient: new Map(), ...(name === undefined ? {} : { name }) };
    output.push(unified);
    scope.current = [unified];
    this.totalTris += triangleCount(geometry) - totalBefore;
    if (this.totalTris > MAX_TOTAL_TRIS) throw new DslError(`total triangle count would exceed MAX_TOTAL_TRIS=${MAX_TOTAL_TRIS}`, line, 1, 'semantic');
    void triangleCount;
  }

  /** B3D v5.5 `dyntopo`. */
  private applyDyntopoCmd(scope: Scope, st: Extract<Statement, { kind: 'dyntopo' }>): void {
    const line = st.line; const params = st.params; checkKeys(params, DYNTOPO_KEYS, line);
    this.requireMesh(scope, 'dyntopo', line);
    // flood
    if (st.flood) {
      for (const n of scope.current) { if (n.kind !== 'mesh') continue; const cur = n.dyntopo ?? defaultDyntopo(); const before = triangleCount(n.geometry); const next = dyntopoFlood(n.geometry, { enable: true, method: cur.method, mode: cur.mode, detail: cur.detail, ...(cur.resolution !== undefined ? { resolution: cur.resolution } : {}) }, line); n.geometry.dispose(); n.geometry = next; this.totalTris += triangleCount(next) - before; }
      return;
    }
    for (const n of scope.current) {
      if (n.kind !== 'mesh') continue;
      const cur = n.dyntopo ?? defaultDyntopo();
      const enableP = findParam(params, 'enable');
      const enable = enableP ? (enableP.value.kind === 'bool' ? enableP.value.value : numParam(params, 'enable', scope, 1, line) !== 0) : cur.enable;
      const method = (enumParam(params, 'method', scope, cur.method, line)) as DyntopoMethod;
      if (method !== 'subdivide' && method !== 'collapse' && method !== 'subdivide_collapse') throw new DslError(`dyntopo method must be subdivide|collapse|subdivide_collapse`, line, 1, 'semantic');
      const dmode = enumParam(params, 'mode', scope, cur.mode, line);
      if (dmode !== 'constant' && dmode !== 'brush') throw new DslError(`dyntopo mode must be constant|brush`, line, 1, 'semantic');
      const detail = numParam(params, 'detail', scope, cur.detail, line);
      const resolution = findParam(params, 'resolution') ? numParam(params, 'resolution', scope, 20, line) : cur.resolution;
      const next: DyntopoState = { enable, method, mode: dmode as DyntopoMode, detail: detail < DYNTOPO_MIN_L ? DYNTOPO_MIN_L : detail, ...(resolution !== undefined ? { resolution } : {}) };
      n.dyntopo = next;
    }
  }

  // ---------------- B3D v3 verifier refs + contract eval ----------------
  private resolveRef(ref: VerifyRef, scope: Scope, line: number): ResolvedRef {
    if (ref.kind === 'at') {
      const x = this.ef(ref.x, scope, line); const y = this.ef(ref.y, scope, line); const z = this.ef(ref.z, scope, line);
      return { type: 'point', point: new THREE.Vector3(x, y, z) };
    }
    if (ref.kind === 'ground') {
      const x = this.ef(ref.x, scope, line); const z = this.ef(ref.z, scope, line);
      return { type: 'point', point: new THREE.Vector3(x, 0, z) };
    }
    if (ref.kind !== 'node') return { type: 'scene' };
    return resolveChain(ref.path, scope, ref.line);
  }

  private evalPending(p: PendingContract, roots: SceneNode[]): ContractResult {
    const { kind, line, col } = p;
    if (kind === 'assert') {
      let passed = false; let message = '';
      try {
        const env: FnEnv = { ...(p.assertFnEnv ?? {}), resolveNodeProp: (node, prop) => readNodeProp(node as SceneNode, prop) };
        const v = evalExpr(p.assertExpr!, p.assertVars!, env);
        passed = v !== 0;
        message = passed ? `assert passed (value ${fmtN(v)})` : `assert failed (value ${fmtN(v)}; truthiness requires nonzero)`;
      } catch (e) {
        passed = false; message = `assert threw: ${(e as Error).message}`;
      }
      return { passed, kind, line, col, message };
    }
    // ===================== B3D v4 coherence verifiers (final settled world matrices) =====================
    if (kind === 'verify_manifold' || kind === 'verify_connected' || kind === 'verify_mesh_apart' ||
        kind === 'verify_inside' || kind === 'verify_symmetric' || kind === 'verify_upright' || kind === 'verify_no_duplicates' ||
        kind === 'verify_single_component' || kind === 'verify_no_self_intersect') {
      return this.evalV4Contract(p, roots);
    }
    // verify_* need world-space; nodes + parents are settled
    const measured = (r: ResolvedRef | undefined): string => describeRef(r);
    try {
      switch (kind) {
        case 'verify_touch': {
          const a = refPoint(p.a); const b = refPoint(p.b); const tol = p.tol ?? 0.02;
          const d = a.distanceTo(b);
          const passed = d <= tol + 1e-9;
          return { passed, kind, line, col, message: `verify_touch ${measured(p.a)} <-> ${measured(p.b)}: distance=${fmtN(d)} tol=${fmtN(tol)} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_seated': {
          const top = refBBox(p.top); const base = refBBox(p.base); const tol = p.tol ?? 0.03;
          const dy = Math.abs(top.min.y - base.max.y);
          const overlapX = top.min.x <= base.max.x + 1e-9 && base.min.x <= top.max.x + 1e-9;
          const overlapZ = top.min.z <= base.max.z + 1e-9 && base.min.z <= top.max.z + 1e-9;
          const passed = dy <= tol + 1e-9 && overlapX && overlapZ;
          const why = dy > tol + 1e-9 ? `|top.minY-base.maxY|=${fmtN(dy)} > tol=${fmtN(tol)}`
            : (!overlapX ? 'XZ bboxes do not overlap (X)' : !overlapZ ? 'XZ bboxes do not overlap (Z)' : 'seated');
          return { passed, kind, line, col, message: `verify_seated ${measured(p.top)} on ${measured(p.base)}: dy=${fmtN(dy)} tol=${fmtN(tol)} overlapX=${overlapX} overlapZ=${overlapZ} ${passed ? 'passed' : `FAILED (${why})`}` };
        }
        case 'verify_grounded': {
          const bb = refBBox(p.node); const tol = p.tol ?? 0.03;
          const dy = Math.abs(bb.min.y);
          const passed = dy <= tol + 1e-9;
          return { passed, kind, line, col, message: `verify_grounded ${measured(p.node)}: |worldMinY|=${fmtN(dy)} tol=${fmtN(tol)} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_apart': {
          const a = refBBox(p.a); const b = refBBox(p.b); const min = p.min ?? 0;
          const sep = separation(a, b);
          const passed = sep >= min - 1e-9;
          return { passed, kind, line, col, message: `verify_apart ${measured(p.a)} <-> ${measured(p.b)}: separation=${fmtN(sep)} min=${fmtN(min)} ${passed ? 'passed' : 'FAILED'}` };
        }
        default:
          return { passed: false, kind, line, col, message: `unknown contract kind '${kind}'` };
      }
    } catch (e) {
      return { passed: false, kind, line, col, message: `${kind} could not be evaluated: ${(e as Error).message}` };
    }
  }

  // ===================== B3D v4 coherence verifier evaluation =====================
  private evalV4Contract(p: PendingContract, roots: SceneNode[]): ContractResult {
    const { kind, line, col } = p;
    const measured = (r: ResolvedRef | undefined): string => describeRef(r);
    try {
      switch (kind) {
        case 'verify_manifold': {
          const meshes = meshesOf(p.node, roots);
          if (meshes.length === 0) return fail(kind, line, col, `verify_manifold ${measured(p.node)}: no meshes`);
          const problems: string[] = [];
          for (const m of meshes) {
            const rep = manifoldReport(m, worldMatrix(m));
            if (!rep.ok) {
              const at = rep.defectCenter ? ` at (${fmtN(rep.defectCenter.x)},${fmtN(rep.defectCenter.y)},${fmtN(rep.defectCenter.z)})` : '';
              problems.push(`${m.name ?? m.kind}: ${rep.issues.join('; ')}${at}`);
            }
          }
          const passed = problems.length === 0;
          return { passed, kind, line, col, message: `verify_manifold ${measured(p.node)}: ${passed ? 'watertight, no NaN/degenerate, V>0' : problems.join(' | ')} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_connected': {
          const meshes = meshesOf(p.node, roots);
          const tol = p.tol ?? 0.03;
          const { reached, floating } = connectivityCheck(meshes, tol, this.linkedPairs);
          const passed = floating.length === 0;
          return { passed, kind, line, col, message: `verify_connected ${measured(p.node)}: tol=${fmtN(tol)} reached=${reached}/${meshes.length} ${passed ? 'passed' : `FAILED (floating: ${floating.join(', ')})`}` };
        }
        case 'verify_mesh_apart': {
          const A = meshTrisOf(p.a, roots); const B = meshTrisOf(p.b, roots); const min = p.min ?? 0;
          if (A.length === 0 || B.length === 0) return fail(kind, line, col, `verify_mesh_apart ${measured(p.a)} <-> ${measured(p.b)}: empty mesh`);
          const res = meshApart(A, B); const passed = !res.intersects && res.distance >= min - 1e-9;
          return { passed, kind, line, col, message: `verify_mesh_apart ${measured(p.a)} <-> ${measured(p.b)}: dist=${fmtN(res.distance)} intersects=${res.intersects} min=${fmtN(min)} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_inside': {
          const outer = meshTrisOf(p.outer, roots); const margin = p.margin ?? 0.01;
          // outer must be closed/manifold
          const outerMeshes = meshesOf(p.outer, roots);
          for (const m of outerMeshes) { const rep = manifoldReport(m, worldMatrix(m)); if (!rep.ok) return fail(kind, line, col, `verify_inside outer ${measured(p.outer)} is not closed/manifold (${rep.issues.join('; ')})`); }
          if (outer.length === 0) return fail(kind, line, col, `verify_inside outer ${measured(p.outer)}: no mesh`);
          const outerBVH = buildTriangleBVH(outer); // built once; reused for every inner vertex
          const innerMeshes = meshesOf(p.inner, roots);
          const problems: string[] = [];
          for (const im of innerMeshes) {
            const triSet = meshWorldTriangles(im, worldMatrix(im));
            // gather inner vertices; `break` exits only the [a,b,c] loop, as before
            for (const t of triSet) for (const v of [t.a, t.b, t.c]) {
              if (!pointInsideMeshBvh(v, outerBVH)) { problems.push(`${im.name ?? 'inner'} vertex not strictly inside`); break; }
              const d = pointToMeshDistBvh(v, outerBVH); if (d < margin - 1e-9) { problems.push(`${im.name ?? 'inner'} vertex margin ${fmtN(d)} < ${fmtN(margin)}`); break; }
            }
          }
          const passed = problems.length === 0;
          return { passed, kind, line, col, message: `verify_inside ${measured(p.inner)} in ${measured(p.outer)}: margin=${fmtN(margin)} ${passed ? 'passed' : `FAILED (${[...new Set(problems)].slice(0, 4).join('; ')})`}` };
        }
        case 'verify_symmetric': {
          const meshes = meshesOf(p.node, roots); const tol = p.tol ?? 0.01; const axis = p.axis ?? 'x';
          const pts: THREE.Vector3[] = [];
          for (const m of meshes) for (const t of meshWorldTriangles(m, worldMatrix(m))) { pts.push(t.a, t.b, t.c); }
          // symmetry plane `axis=0` in node local -> world; `scene` -> world axis=0
          let planePoint = new THREE.Vector3(0, 0, 0); let planeNormal = axisVec3(axis);
          if (p.node && p.node.type !== 'scene') {
            const node = nodeOf(p.node, roots);
            if (node) { const wm = worldMatrix(node); planePoint = new THREE.Vector3().applyMatrix4(wm); planeNormal = transformDirUpper3(wm, axisVec3(axis)); }
          }
          const passed = pts.length > 0 && symmetricCheck(pts, planePoint, planeNormal, tol);
          return { passed, kind, line, col, message: `verify_symmetric ${measured(p.node)} axis:${axis} tol=${fmtN(tol)} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_upright': {
          const node = nodeOf(p.node, roots); const maxTilt = p.maxTilt ?? 1.0;
          if (!node) return fail(kind, line, col, `verify_upright ${measured(p.node)}: unknown node`);
          const up = transformDirUpper3(worldMatrix(node), new THREE.Vector3(0, 1, 0));
          const tilt = Math.acos(Math.max(-1, Math.min(1, up.dot(new THREE.Vector3(0, 1, 0))))) * 180 / Math.PI;
          const passed = tilt <= maxTilt + 1e-9;
          return { passed, kind, line, col, message: `verify_upright ${measured(p.node)}: tilt=${fmtN(tilt)}deg maxTilt=${fmtN(maxTilt)} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_no_duplicates': {
          const meshes = meshesOf(p.node, roots); const tol = p.tol ?? 0.01;
          const sigs = meshes.filter((m) => m.kind === 'mesh').map((m) => ({ name: m.name ?? m.kind, sig: meshSignature(meshWorldTriangles(m, worldMatrix(m)), m.kind === 'mesh' ? triangleCount(m.geometry) : 0) })).filter((x) => x.sig);
          const dups: string[] = [];
          for (let i = 0; i < sigs.length; i++) for (let j = i + 1; j < sigs.length; j++) {
            const a = sigs[i]!.sig!; const b = sigs[j]!.sig!;
            if (a.tris === b.tris &&
              a.center.distanceTo(b.center) <= tol + 1e-9 &&
              a.size.distanceTo(b.size) <= tol + 1e-9) dups.push(`${sigs[i]!.name} ~ ${sigs[j]!.name}`);
          }
          const passed = dups.length === 0;
          return { passed, kind, line, col, message: `verify_no_duplicates ${measured(p.node)}: tol=${fmtN(tol)} ${passed ? 'passed' : `FAILED (${dups.slice(0, 6).join(', ')})`}` };
        }
        case 'verify_single_component': {
          const meshes = meshesOf(p.node, roots).filter((m) => m.kind === 'mesh');
          if (meshes.length === 0) return fail(kind, line, col, `verify_single_component ${measured(p.node)}: no meshes`);
          const problems: string[] = [];
          for (const m of meshes) {
            const comps = meshConnectedComponents(m, worldMatrix(m));
            if (comps.length !== 1) {
              const name = m.name ?? m.kind;
              const extras = comps.map((c, i) => `#${i} triCount=${c.triCount} center=(${fmtN(c.center.x)},${fmtN(c.center.y)},${fmtN(c.center.z)})`);
              problems.push(`${name}: ${comps.length} connected components (expected 1); islands: ${extras.join('; ')}`);
            }
          }
          const passed = problems.length === 0;
          return { passed, kind, line, col, message: `verify_single_component ${measured(p.node)}: ${passed ? 'single connected component per mesh' : problems.join(' | ')} ${passed ? 'passed' : 'FAILED'}` };
        }
        case 'verify_no_self_intersect': {
          const tris = meshTrisOf(p.node, roots);
          const res = meshSelfIntersections(tris);
          const passed = res.count === 0;
          const at = res.firstCenter ? ` at (${fmtN(res.firstCenter.x)},${fmtN(res.firstCenter.y)},${fmtN(res.firstCenter.z)})` : '';
          return { passed, kind, line, col, message: `verify_no_self_intersect ${measured(p.node)}: count=${res.count}${at} ${passed ? 'passed' : 'FAILED'}` };
        }
        default:
          return fail(kind, line, col, `unknown contract kind '${kind}'`);
      }
    } catch (e) {
      return { passed: false, kind, line, col, message: `${kind} could not be evaluated: ${(e as Error).message}` };
    }
  }

  // ---- params ----
  private validateKeys(prim: PrimKind, params: Param[], line: number): void {
    const allowed = ALLOWED_KEYS[prim];
    for (const p of params) {
      if (COMMON_KEYS.has(p.key)) continue;
      if (!allowed.has(p.key)) throw new DslError(`unknown parameter '${p.key}' for '${prim}'`, line, 1, 'semantic');
    }
  }

  private validateTubeKeys(params: Param[], line: number): void {
    for (const p of params) {
      if (COMMON_KEYS.has(p.key)) continue;
      if (!TUBE_KEYS.has(p.key)) throw new DslError(`unknown parameter '${p.key}' for 'tube'`, line, 1, 'semantic');
    }
  }

  private tubeParams(p: PrimitiveParams): TubeParams {
    const radius = num(p, 'radius', 0.05);
    return {
      radius,
      radiusEnd: num(p, 'radiusEnd', radius),
      radialSegments: Math.max(3, Math.floor(num(p, 'radialSegments', 10))),
      tubularSegments: Math.max(1, Math.floor(num(p, 'tubularSegments', 64))),
      closed: boolNum(p, 'closed', false),
    };
  }

  private primitiveParams(params: Param[], scope: Scope, line: number): PrimitiveParams {
    const out: PrimitiveParams = {};
    for (const p of params) {
      if (MAT_KEYS.has(p.key) || p.key === 'name') continue;
      switch (p.value.kind) {
        case 'expr': out[p.key] = evalFinite(p.value.expr, scope.vars, line, scope.fnEnv); break;
        case 'bool': out[p.key] = p.value.value ? 1 : 0; break;
        case 'ident': out[p.key] = p.value.value; break;
        case 'color': out[p.key] = p.value.value; break;
        case 'vec': throw new DslError(`vector value not allowed for '${p.key}'`, line, 1, 'semantic');
      }
    }
    return out;
  }
}

const V5_CREATE_KEYS = new Set(['uSegs','vSegs','uClosed','vClosed','capStart','capEnd']);
const V5_SDF_KEYS = new Set(['resolution','voxelSize','bounds','padding','smoothIters','smooth','blend']);
const MAT_KEYS = new Set(['color', 'roughness', 'metalness', 'material', 'opacity', 'emissive', 'emissiveIntensity']);
const COMMON_KEYS = new Set(['color', 'roughness', 'metalness', 'material', 'name', 'opacity', 'emissive', 'emissiveIntensity']);
const TUBE_KEYS = new Set(['radius', 'radiusEnd', 'radialSegments', 'tubularSegments', 'closed']);
const ALLOWED_KEYS: Record<PrimKind, Set<string>> = {
  box: new Set(['width', 'height', 'depth', 'size', 'widthSegments', 'heightSegments', 'depthSegments']),
  sphere: new Set(['radius', 'widthSegments', 'heightSegments']),
  cylinder: new Set(['radius', 'radiusTop', 'radiusBottom', 'height', 'radialSegments', 'heightSegments', 'openEnded']),
  cone: new Set(['radius', 'height', 'radialSegments', 'heightSegments', 'openEnded']),
  torus: new Set(['radius', 'tube', 'radialSegments', 'tubularSegments', 'arc']),
  plane: new Set(['width', 'height', 'widthSegments', 'heightSegments']),
  lathe: new Set(['segments', 'arc']),
  profile: new Set(['depth', 'bevel', 'bevelSegments', 'steps']),
  extrude: new Set(['depth', 'bevel', 'bevelSegments', 'steps']),
};

// ---------- helpers ----------

const SCULPT_MODES = new Set(['push','pull','smooth','pinch','draw','inflate','clay','crease','flatten','grab','snake_hook']);
const SCULPT_KEYS = new Set(['mode', 'at', 'radius', 'strength', 'falloff', 'dir', 'symmetry', 'clamp']);
const DISPLACE_KEYS = new Set(['strength', 'scale', 'seed']);
const DEFORM_KEYS = new Set(['type', 'axis', 'amount', 'dir']);

function checkKeys(params: Param[], allowed: Set<string>, line: number): void {
  for (const p of params) if (!allowed.has(p.key)) throw new DslError(`unknown parameter '${p.key}'`, line, 1, 'semantic');
}

function num(p: PrimitiveParams, key: string, dflt: number): number {
  const v = p[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function boolNum(p: PrimitiveParams, key: string, dflt: boolean): boolean {
  const v = p[key];
  if (typeof v === 'number') return v !== 0;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return dflt;
}

function findParam(params: Param[], key: string): Param | undefined { return params.find((p) => p.key === key); }

function numParam(params: Param[], key: string, scope: Scope, dflt: number, line: number): number {
  const p = findParam(params, key);
  if (!p) return dflt;
  return numValue(p, scope, line);
}

function numValue(p: Param, scope: Scope, line: number): number {
  if (p.value.kind !== 'expr') throw new DslError(`expected numeric value for '${p.key}'`, line, 1, 'semantic');
  return evalFinite(p.value.expr, scope.vars, line, scope.fnEnv);
}

function enumParam(params: Param[], key: string, scope: Scope, dflt: string, line: number): string {
  const p = findParam(params, key);
  if (!p) return dflt;
  void scope;
  if (p.value.kind === 'ident') return p.value.value;
  if (p.value.kind === 'expr' && p.value.expr.kind === 'var') return p.value.expr.name;
  throw new DslError(`expected identifier value for '${key}'`, line, 1, 'semantic');
}

function axisParam(params: Param[], key: string, scope: Scope, dflt: Axis, line: number): Axis {
  const v = enumParam(params, key, scope, dflt, line);
  return axisFromName(v, line);
}

function axisFromName(v: string, line: number): Axis {
  if (v === 'x' || v === 'y' || v === 'z') return v;
  throw new DslError(`axis must be x|y|z, got '${v}'`, line, 1, 'semantic');
}

function nameFromParams(params: Param[], key: string, scope: Scope, dflt: string): string {
  const p = findParam(params, key);
  if (!p) return dflt;
  void scope;
  if (p.value.kind === 'ident') return p.value.value;
  return dflt;
}

function nameParam(params: Param[], scope: Scope): string | undefined {
  const p = findParam(params, 'name');
  void scope;
  if (p && p.value.kind === 'ident') return p.value.value;
  return undefined;
}

function colorValue(p: Param, scope: Scope, line: number): string {
  void scope;
  if (p.value.kind === 'color') return p.value.value;
  if (p.value.kind === 'ident') return p.value.value;
  throw new DslError(`expected color (#hex) for 'color'`, line, 1, 'semantic');
}

function emissiveValue(p: Param, scope: Scope, line: number): string {
  void scope;
  if (p.value.kind === 'color') return p.value.value;
  if (p.value.kind === 'ident') return p.value.value;
  throw new DslError(`expected color (#hex) for 'emissive'`, line, 1, 'semantic');
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
function clamp(lo: number, v: number, hi: number): number { return v < lo ? lo : v > hi ? hi : v; }

function vec3(e: [Expr, Expr, Expr], scope: Scope, line: number): THREE.Vector3 {
  return new THREE.Vector3(
    evalFinite(e[0], scope.vars, line, scope.fnEnv),
    evalFinite(e[1], scope.vars, line, scope.fnEnv),
    evalFinite(e[2], scope.vars, line, scope.fnEnv),
  );
}

function vec3Param(p: Param, scope: Scope, line: number, env?: FnEnv): THREE.Vector3 {
  if (p.value.kind !== 'vec') throw new DslError(`expected vector value for '${p.key}'`, line, 1, 'semantic');
  const v = p.value.value;
  return new THREE.Vector3(
    evalFinite(v[0]!, scope.vars, line, env ?? scope.fnEnv),
    evalFinite(v[1]!, scope.vars, line, env ?? scope.fnEnv),
    evalFinite(v[2]!, scope.vars, line, env ?? scope.fnEnv),
  );
}

// ---------- B3D v2: sculpting-loop + struct hoisting ----------

export { boundedRange };

const SCULPTING_KINDS = new Set<Statement['kind']>(['let', 'if', 'for', 'sculpt', 'displace', 'deform', 'smooth']);

export function isSculptingLoop(stmts: Statement[]): boolean {
  for (const s of stmts) {
    if (!SCULPTING_KINDS.has(s.kind)) return false;
    if (s.kind === 'if' && (!isSculptingLoop(s.then) || !isSculptingLoop(s.else ?? []))) return false;
    if (s.kind === 'for' && !isSculptingLoop(s.body)) return false;
  }
  return true;
}

function collectStructs(stmts: Statement[], out: Map<string, StructDef>): void {
  for (const s of stmts) {
    if (s.kind === 'struct') {
      if (out.has(s.name)) throw new DslError(`duplicate struct '${s.name}'`, s.line, s.col, 'semantic');
      out.set(s.name, { name: s.name, params: s.params, body: s.body, line: s.line, col: s.col });
      collectStructs(s.body, out);
    } else if (s.kind === 'group') collectStructs(s.body, out);
    else if (s.kind === 'if') { collectStructs(s.then, out); collectStructs(s.else ?? [], out); }
    else if (s.kind === 'for') collectStructs(s.body, out);
  }
}

// ---------- B3D v3: pure fn hoisting + collision checks ----------

function collectFns(stmts: Statement[], out: Map<string, FnDef>): void {
  for (const s of stmts) {
    if (s.kind === 'fn') {
      const def = s.def;
      if (out.has(def.name)) throw new DslError(`duplicate fn '${def.name}'`, def.line, def.col, 'semantic');
      if (def.name in BUILTINS) throw new DslError(`fn '${def.name}' collides with builtin math function`, def.line, def.col, 'semantic');
      out.set(def.name, def);
    } else if (s.kind === 'group') collectFns(s.body, out);
    else if (s.kind === 'if') { collectFns(s.then, out); collectFns(s.else ?? [], out); }
    else if (s.kind === 'for') collectFns(s.body, out);
    else if (s.kind === 'struct') collectFns(s.body, out);
  }
}

function checkNameCollisions(structs: Map<string, StructDef>, fns: Map<string, FnDef>): void {
  for (const name of fns.keys()) {
    if (structs.has(name)) throw new DslError(`fn '${name}' collides with struct '${name}'`, fns.get(name)!.line, fns.get(name)!.col, 'semantic');
  }
  for (const name of structs.keys()) {
    if (name in BUILTINS) throw new DslError(`struct '${name}' collides with builtin math function`, structs.get(name)!.line, structs.get(name)!.col, 'semantic');
  }
}

// ---------- B3D v3 point-collector (lathe / extrude / tube share) ----------

/** Collect concrete points (numbers) from a PointBlock in source order; embedded let/if/for; child scope. */
export function collectPoints(block: PointBlock, scope: Scope, dims: number): number[][] {
  const out: number[][] = [];
  const child = cloneScopeForPoints(scope);
  runPointBlock(block, child, out, dims);
  return out;
}

function cloneScopeForPoints(scope: Scope): Scope {
  const s: Scope = { vars: new Map<string, DslValue>(scope.vars), material: scope.material, current: scope.current, nodeRefs: new Map(scope.nodeRefs), fnEnv: scope.fnEnv };
  return s;
}

function runPointBlock(stmts: PointStmt[], scope: Scope, out: number[][], dims: number): void {
  for (const s of stmts) runPointStmt(s, scope, out, dims);
}

function runPointStmt(s: PointStmt, scope: Scope, out: number[][], dims: number): void {
  switch (s.kind) {
    case 'point': {
      const coords = s.coords.map((e) => evalFinite(e, scope.vars, s.line, scope.fnEnv));
      if (coords.length !== dims) throw new DslError(`point expects ${dims} components`, s.line, 1, 'semantic');
      out.push(coords);
      return;
    }
    case 'let': { const v = evalValue(s.expr, scope.vars, scope.fnEnv); scope.vars.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line))); return; }
    case 'push': { pushInScope(scope.vars, s.name, evalValue(s.expr, scope.vars, scope.fnEnv), s.line); return; }
    case 'if': {
      if (truthy(evalExpr(s.cond, scope.vars, scope.fnEnv))) runPointBlock(s.then, scope, out, dims);
      else if (s.else) runPointBlock(s.else, scope, out, dims);
      return;
    }
    case 'for': {
      const start = evalFinite(s.start, scope.vars, s.line, scope.fnEnv);
      const end = evalFinite(s.end, scope.vars, s.line, scope.fnEnv);
      const step = s.step ? evalFinite(s.step, scope.vars, s.line, scope.fnEnv) : 1;
      const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
      const savedHad = scope.vars.has(s.name); const saved = scope.vars.get(s.name);
      try {
        for (const v of values) {
          const child: Scope = { vars: new Map<string, DslValue>(scope.vars), material: scope.material, current: scope.current, nodeRefs: scope.nodeRefs, fnEnv: scope.fnEnv };
          child.vars.set(s.name, dnum(v));
          runPointBlock(s.body, child, out, dims);
        }
      } finally {
        if (savedHad) scope.vars.set(s.name, saved!); else scope.vars.delete(s.name);
      }
      return;
    }
  }
}

// ---------- B3D v3 tube helpers ----------

/** Dedup consecutive identical points + guard degenerate curve. Returns cleaned list. */
function sanitizeTubePoints(pts: number[][], line: number): THREE.Vector3[] {
  if (pts.length < 2) throw new DslError(`tube needs at least 2 'point' entries (got ${pts.length})`, line, 1, 'semantic');
  const out: THREE.Vector3[] = [];
  for (const p of pts) {
    const v = new THREE.Vector3(p[0]!, p[1]!, p[2]!);
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) throw new DslError(`tube point has non-finite coordinate`, line, 1, 'semantic');
    const prev = out[out.length - 1];
    if (prev && prev.distanceTo(v) <= TUBE_DEDUP_EPS) continue; // drop duplicate consecutive
    out.push(v);
  }
  if (out.length < 2) throw new DslError(`tube needs at least 2 distinct points (fewer than 2 distinct points remain after dedup)`, line, 1, 'semantic');
  return out;
}

function curveLength(points: THREE.Vector3[], closed: boolean): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += points[i - 1]!.distanceTo(points[i]!);
  if (closed && points.length > 1) len += points[points.length - 1]!.distanceTo(points[0]!);
  return len;
}

// ---------- matrix / node ----------

function setPosition(n: SceneNode, v: THREE.Vector3): void { n.matrix.elements[12] = v.x; n.matrix.elements[13] = v.y; n.matrix.elements[14] = v.z; }

function setRotationDeg(n: SceneNode, v: THREE.Vector3): void {
  const pos = new THREE.Vector3(); const quat = new THREE.Quaternion(); const scl = new THREE.Vector3();
  n.matrix.decompose(pos, quat, scl);
  const e = new THREE.Euler((v.x * Math.PI) / 180, (v.y * Math.PI) / 180, (v.z * Math.PI) / 180, 'XYZ');
  quat.setFromEuler(e);
  n.matrix.compose(pos, quat, scl);
}

function setScale(n: SceneNode, v: THREE.Vector3): void {
  const pos = new THREE.Vector3(); const quat = new THREE.Quaternion(); const scl = new THREE.Vector3();
  n.matrix.decompose(pos, quat, scl);
  scl.set(v.x, v.y, v.z);
  n.matrix.compose(pos, quat, scl);
}

function mirrorMatrix(axisIdx: number): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const e = m.elements;
  e[0] = axisIdx === 0 ? -1 : 1;
  e[5] = axisIdx === 1 ? -1 : 1;
  e[10] = axisIdx === 2 ? -1 : 1;
  return m;
}

function mirrorVec(v: THREE.Vector3, axisIdx: number): THREE.Vector3 {
  if (axisIdx === 0) v.x = -v.x; else if (axisIdx === 1) v.y = -v.y; else v.z = -v.z;
  return v;
}

function cloneNode(n: SceneNode, matrix: THREE.Matrix4): SceneNode {
  const material = { ...n.material };
  const anchors = new Map<string, THREE.Vector3>();
  for (const [k, v] of n.anchors) anchors.set(k, v.clone());
  const anchorOrient = new Map<string, AnchorOrientation>();
  for (const [k, v] of n.anchorOrient) anchorOrient.set(k, { dir: v.dir.clone(), up: v.up.clone() });
  if (n.kind === 'mesh') {
    const clone: MeshNode = { kind: 'mesh', geometry: cloneGeometry(n.geometry), matrix, material, anchors, anchorOrient, ...(n.name === undefined ? {} : { name: n.name }) };
    return clone;
  }
  const clone: GroupNode = { kind: 'group', matrix, material, children: n.children.map((c) => cloneNode(c, c.matrix.clone())), anchors, anchorOrient, ...(n.name === undefined ? {} : { name: n.name }) };
  return clone;
}

// ---------- B3D v3 nodeRefs ----------

function registerNode(scope: Scope, name: string, node: SceneNode): void {
  scope.nodeRefs.set(name, { node });
  registerNodeAnchor(scope, node);
}

/** keep scoped registration fresh; node object is shared so anchors update in place. */
function registerNodeAnchor(_scope: Scope, _node: SceneNode): void { /* no-op; node object shared */ }

export function findNode(scope: Scope, name: string): SceneNode | undefined {
  let s: Scope | undefined = scope;
  while (s) { const r = s.nodeRefs.get(name); if (r) return r.node; s = s.parentScope; }
  return undefined;
}

function findDescendant(node: SceneNode, name: string): SceneNode | undefined {
  if (node.name === name) return node;
  if (node.kind === 'group') {
    for (const c of node.children) { const f = findDescendant(c, name); if (f) return f; }
  }
  return undefined;
}

/**
 * Resolve `a`, `a.b`, `a.b.c`, `step.post_top`, etc. to a ResolvedRef.
 * - `a` -> node center
 * - `a.anchor` -> anchor point on node `a`
 * - `a.b.c` -> descendant `b` then anchor `c`, or anchor key `b.c`, or flattened `b_c`
 * - struct `step` exposes child anchors as `step.post_top` + `step.post.top`
 */
function resolveChain(chain: string[], scope: Scope, _line: number): ResolvedRef {
  const head = chain[0]!;
  const node = findNode(scope, head);
  if (!node) return { type: 'missing', name: chain.join('.') };
  const rest = chain.slice(1);
  if (rest.length === 0) return { type: 'node', node };
  // direct anchor on node
  if (rest.length === 1 && node.anchors.has(rest[0]!)) return { type: 'anchor', node, anchor: rest[0]! };
  // flattened `<child>_<anchor>` key on this node
  const flat = rest.join('_');
  const flatAnchor = findFlattenedAnchor(node, flat);
  if (flatAnchor) return { type: 'anchor', node: flatAnchor.node, anchor: flatAnchor.anchor };
  // dotted key stored directly
  if (rest.length === 1 && node.anchors.has(rest[0]!)) return { type: 'anchor', node, anchor: rest[0]! };
  // descendant named rest[0]
  const child = findDescendant(node, rest[0]!);
  if (child) {
    if (rest.length === 1) return { type: 'node', node: child };
    if (rest.length === 2 && child.anchors.has(rest[1]!)) return { type: 'anchor', node: child, anchor: rest[1]! };
    // nested child.anchor
    const grand = findDescendant(child, rest[1]!);
    if (grand) { if (rest.length === 2) return { type: 'node', node: grand }; if (rest.length === 3 && grand.anchors.has(rest[2]!)) return { type: 'anchor', node: grand, anchor: rest[2]! }; }
  }
  // fallback: anchor key on node
  if (node.anchors.has(flat)) return { type: 'anchor', node, anchor: flat };
  return { type: 'missing', name: chain.join('.') };
}

function findFlattenedAnchor(node: SceneNode, key: string): { node: SceneNode; anchor: string } | undefined {
  // flattened `<childName>_<anchor>` or child `<key>` with... search descendants
  const search = (n: SceneNode, childName: string | undefined): { node: SceneNode; anchor: string } | undefined => {
    for (const [a] of n.anchors) {
      const k = childName === undefined ? a : `${childName}_${a}`;
      if (k === key) return { node: n, anchor: a };
    }
    if (n.kind === 'group') {
      for (const c of n.children) { const f = search(c, c.name); if (f) return f; }
    }
    return undefined;
  };
  // check node's own anchors first
  for (const [a] of node.anchors) if (a === key) return { node, anchor: a };
  // then descendants with flattened child prefix
  if (node.kind === 'group') {
    for (const c of node.children) { const f = search(c, c.name); if (f) return f; }
  }
  return undefined;
}

// ---------- world-space helpers ----------

export function setParents(roots: SceneNode[], parent: SceneNode | undefined): void {
  for (const n of roots) {
    n.parent = parent;
    if (n.kind === 'group') setParents(n.children, n);
  }
}

export function worldMatrix(n: SceneNode): THREE.Matrix4 {
  const chain: SceneNode[] = [];
  let cur: SceneNode | undefined = n;
  while (cur) { chain.push(cur); cur = cur.parent; }
  const m = new THREE.Matrix4();
  for (let i = chain.length - 1; i >= 0; i--) m.multiply(chain[i]!.matrix);
  return m;
}

export interface BBox { min: THREE.Vector3; max: THREE.Vector3; }

export function emptyBBox(): BBox { return { min: new THREE.Vector3(Infinity, Infinity, Infinity), max: new THREE.Vector3(-Infinity, -Infinity, -Infinity) }; }

/** World-space AABB of a node (incl. children + node local matrix + ancestors). */
export function worldBBox(node: SceneNode): BBox {
  const out = emptyBBox();
  const wm = worldMatrix(node);
  accumulateBBox(node, wm, out);
  return out;
}

function accumulateBBox(node: SceneNode, nodeWorld: THREE.Matrix4, out: BBox): void {
  if (node.kind === 'mesh') {
    const g = node.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    const bb = g.boundingBox;
    if (bb) {
      const { min, max } = bb;
      const corners = [
        [min.x, min.y, min.z], [min.x, min.y, max.z], [min.x, max.y, min.z], [min.x, max.y, max.z],
        [max.x, min.y, min.z], [max.x, min.y, max.z], [max.x, max.y, min.z], [max.x, max.y, max.z],
      ];
      for (const [x, y, z] of corners) { const p = new THREE.Vector3(x, y, z).applyMatrix4(nodeWorld); expandBox(out, p); }
    }
  } else {
    for (const c of node.children) accumulateBBox(c, nodeWorld.clone().multiply(c.matrix), out);
  }
}

function expandBox(acc: BBox, p: THREE.Vector3): void { acc.min.min(p); acc.max.max(p); }
export function boxValid(b: BBox): boolean { return b.min.x <= b.max.x && b.min.y <= b.max.y && b.min.z <= b.max.z; }

/** World-space anchor point. `anchor===''` -> node-local origin. */
export function anchorWorld(node: SceneNode, anchor: string): THREE.Vector3 {
  const local = (anchor === '' ? undefined : node.anchors.get(anchor)) ?? new THREE.Vector3(0, 0, 0);
  return local.clone().applyMatrix4(worldMatrix(node));
}

/** B3D v4 transform a local direction by upper-3x3 (normal/rotation) of world matrix, normalized. */
export function transformDirUpper3(m: THREE.Matrix4, v: THREE.Vector3): THREE.Vector3 {
  const out = v.clone();
  const e = m.elements;
  // upper 3x3 (column-major in Matrix4)
  const x = out.x; const y = out.y; const z = out.z;
  out.x = e[0]! * x + e[4]! * y + e[8]! * z;
  out.y = e[1]! * x + e[5]! * y + e[9]! * z;
  out.z = e[2]! * x + e[6]! * y + e[10]! * z;
  const len = out.length();
  if (len > 1e-12) out.multiplyScalar(1 / len); else out.set(0, 1, 0);
  return out;
}

/** B3D v4 world-space anchored `dir`. Default `0,1,0`. */
export function anchorWorldDir(node: SceneNode, anchor: string): THREE.Vector3 {
  const local = node.anchorOrient.get(anchor)?.dir ?? new THREE.Vector3(0, 1, 0);
  return transformDirUpper3(worldMatrix(node), local);
}

/** B3D v4 world-space anchored `up`. Default `0,0,1`. */
export function anchorWorldUp(node: SceneNode, anchor: string): THREE.Vector3 {
  const local = node.anchorOrient.get(anchor)?.up ?? new THREE.Vector3(0, 0, 1);
  return transformDirUpper3(worldMatrix(node), local);
}

/** B3D v4 oriented anchor frame. */
export interface AnchorFrame { p: THREE.Vector3; dir: THREE.Vector3; up: THREE.Vector3; }

export function anchorFrameWorld(node: SceneNode, anchor: string): AnchorFrame {
  return { p: anchorWorld(node, anchor), dir: anchorWorldDir(node, anchor), up: anchorWorldUp(node, anchor) };
}


function refPoint(r: ResolvedRef | undefined): THREE.Vector3 {
  if (!r) throw new DslError(`missing reference`, 0, 1, 'semantic');
  if (r.type === 'point') return r.point.clone();
  if (r.type === 'missing') throw new DslError(`unknown node reference '${r.name}'`, 0, 1, 'semantic');
  if (r.type === 'scene') throw new DslError(`'scene' reference has no single point`, 0, 1, 'semantic');
  if (r.type === 'anchor') return anchorWorld(r.node, r.anchor);
  // node center
  const bb = worldBBox(r.node);
  if (!boxValid(bb)) throw new DslError(`node has no geometry for reference`, 0, 1, 'semantic');
  return bb.min.clone().add(bb.max).multiplyScalar(0.5);
}

function refBBox(r: ResolvedRef | undefined): BBox {
  if (!r) throw new DslError(`missing reference`, 0, 1, 'semantic');
  if (r.type === 'missing') throw new DslError(`unknown node reference '${r.name}'`, 0, 1, 'semantic');
  if (r.type === 'scene') throw new DslError(`'scene' reference has no single bounding box`, 0, 1, 'semantic');
  if (r.type === 'point') return { min: r.point.clone(), max: r.point.clone() };
  if (r.type === 'anchor') { const p = anchorWorld(r.node, r.anchor); return { min: p.clone(), max: p.clone() }; }
  const bb = worldBBox(r.node);
  if (!boxValid(bb)) throw new DslError(`node has no geometry for reference`, 0, 1, 'semantic');
  return bb;
}

/** signed separation between two AABBs: >0 disjoint gap, <0 overlap penetration. */
function separation(a: BBox, b: BBox): number {
  return Math.max(
    a.min.x - b.max.x, b.min.x - a.max.x,
    a.min.y - b.max.y, b.min.y - a.max.y,
    a.min.z - b.max.z, b.min.z - a.max.z,
  );
}

function describeRef(r: ResolvedRef | undefined): string {
  if (!r) return '?';
  if (r.type === 'point') return `at(${fmtN(r.point.x)},${fmtN(r.point.y)},${fmtN(r.point.z)})`;
  if (r.type === 'missing') return `${r.name}?`;
  if (r.type === 'scene') return 'scene';
  const nm = r.node.name ?? r.node.kind;
  return r.type === 'anchor' ? `${nm}.${r.anchor}` : nm;
}

function fmtN(n: number): string { const r = Math.abs(n) < 1e-9 ? 0 : n; return Number(r.toFixed(4)).toString(); }

// ---------- node counting + stats ----------

function countAllNodes(n: SceneNode): number {
  if (n.kind === 'mesh') return 1;
  return 1 + n.children.reduce((a, c) => a + countAllNodes(c), 0);
}

function countAllTris(n: SceneNode): number {
  if (n.kind === 'mesh') return triangleCount(n.geometry);
  return n.children.reduce((a, c) => a + countAllTris(c), 0);
}

function collectStats(nodes: SceneNode[]): InterpretResult['stats'] {
  let meshes = 0; let groups = 0; let verts = 0; let tris = 0;
  const walk = (n: SceneNode): void => {
    if (n.kind === 'mesh') { meshes++; verts += n.geometry.getAttribute('position')?.count ?? 0; tris += triangleCount(n.geometry); }
    else { groups++; n.children.forEach(walk); }
  };
  nodes.forEach(walk);
  return { nodes: meshes + groups, meshes, groups, verts, tris };
}

// ---------- triangle estimation (before allocation) ----------

function estimateTris(prim: PrimKind, p: PrimitiveParams, line: number): number {
  const f = (k: string, d: number, min = 0): number => {
    const v = typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : d;
    const x = Math.max(min, Math.floor(v));
    if (x > MAX_SEGMENT) throw new DslError(`'${k}' segment count ${x} exceeds cap ${MAX_SEGMENT}`, line, 1, 'semantic');
    return x;
  };
  switch (prim) {
    case 'box': {
      const ws = f('widthSegments', 1, 1); const hs = f('heightSegments', 1, 1); const ds = f('depthSegments', 1, 1);
      return 4 * (ws * hs + ws * ds + hs * ds);
    }
    case 'sphere': { const ws = f('widthSegments', 32, 3); const hs = f('heightSegments', 16, 2); return ws * hs * 2; }
    case 'cylinder': { const rs = f('radialSegments', 32, 3); const hs = f('heightSegments', 1, 1); return 2 * rs * hs + 2 * rs; }
    case 'cone': { const rs = f('radialSegments', 32, 3); const hs = f('heightSegments', 1, 1); return rs * hs + rs; }
    case 'torus': { const rs = f('radialSegments', 24, 3); const ts = f('tubularSegments', 48, 3); return rs * ts * 2; }
    case 'plane': { const ws = f('widthSegments', 1, 1); const hs = f('heightSegments', 1, 1); return ws * hs * 2; }
    case 'lathe': case 'profile': case 'extrude': return 0;
  }
}

function estimateExtrudeTris(pointCount: number, p: PrimitiveParams, flatKeyword: boolean, line: number): number {
  const N = Math.max(3, pointCount);
  const stepsV = num(p, 'steps', 1); const steps = Math.max(1, Math.floor(stepsV));
  const bevelV = num(p, 'bevel', 0); const bevelOn = bevelV > 0 && !flatKeyword;
  const bevelSegV = num(p, 'bevelSegments', 1); const bevelSeg = Math.max(0, Math.floor(bevelSegV));
  const depth = flatKeyword ? 0 : num(p, 'depth', 1);
  if (!Number.isFinite(stepsV) || steps > MAX_SEGMENT) throw new DslError(`'steps' ${stepsV} exceeds cap ${MAX_SEGMENT}`, line, 1, 'semantic');
  if (!Number.isFinite(bevelSegV) || bevelSeg > MAX_SEGMENT) throw new DslError(`'bevelSegments' ${bevelSegV} exceeds cap ${MAX_SEGMENT}`, line, 1, 'semantic');
  if (flatKeyword || (depth <= 0 && !bevelOn)) return Math.max(1, N - 2); // ShapeGeometry-ish
  // sides ~ 2*N per step; bevel rings ~ 2*N per (step boundary + bevelSeg); caps ~ 2*(N-2)
  const sides = 2 * N * steps;
  const bevel = bevelOn ? 2 * N * (steps + 1) * bevelSeg : 0;
  const caps = 2 * Math.max(1, N - 2);
  return sides + bevel + caps;
}

// ---------- extrude / profile ----------

interface ExtrudePoint { x: number; y: number; }

function buildExtrude(points: ExtrudePoint[], params: PrimitiveParams, flatKeyword: boolean, line: number): THREE.BufferGeometry {
  if (points.length < 3) throw new DslError(`profile/extrude needs at least 3 'point' entries`, line, 1, 'semantic');
  const shape = new THREE.Shape();
  shape.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i]!.x, points[i]!.y);
  shape.closePath();

  const depthP = num(params, 'depth', flatKeyword ? 0 : 1);
  const bevel = num(params, 'bevel', 0);
  const depth = flatKeyword ? 0 : depthP;
  const flat = depth <= 0 || flatKeyword;
  const bevelOn = bevel > 0;

  // flat + no bevel -> ShapeGeometry (avoids coplanar overlapping caps)
  if (flat && !bevelOn) return new THREE.ShapeGeometry(shape);

  const steps = Math.max(1, Math.floor(num(params, 'steps', 1)));
  const bevelSegments = Math.max(0, Math.floor(num(params, 'bevelSegments', 1)));
  if (steps > MAX_SEGMENT) throw new DslError(`'steps' exceeds cap ${MAX_SEGMENT}`, line, 1, 'semantic');
  if (bevelSegments > MAX_SEGMENT) throw new DslError(`'bevelSegments' exceeds cap ${MAX_SEGMENT}`, line, 1, 'semantic');

  return new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(depth, 0),
    bevelEnabled: bevelOn,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments,
    steps,
    curveSegments: 8,
  });
}

// re-export for tests
export { triangleCount };


// ===================== B3D v4 helpers =====================

// ---------------- B3D v5 arch_span centerline ----------------
function archCenterline(A: THREE.Vector3, B: THREE.Vector3, fwd: THREE.Vector3, eUp: THREE.Vector3, mid: THREE.Vector3, L: number, rec: ArchRecord): THREE.Vector3[] {
  const segments = rec.segments;
  const riseFactor = rec.rise ?? 1;
  const H = (L / 2) * riseFactor;                       // apex height
  const out: THREE.Vector3[] = [];
  const mk = (fwdOff: number, upOff: number, base: THREE.Vector3): THREE.Vector3 =>
    base.clone().add(fwd.clone().multiplyScalar(fwdOff)).add(eUp.clone().multiplyScalar(upOff));

  if (rec.shape === 'semicircle') {
    // true circular arc. R=(L^2/4+H^2)/(2H); Cc=mid - eUp*(R-H); phiA<phiB; arc top.
    if (H === 0) { /* flat chord */ for (let i = 0; i <= segments; i++) { const t = i / segments; out.push(A.clone().add(B.clone().sub(A).multiplyScalar(t))); } out[0]!.copy(A); out[segments]!.copy(B); return out; }
    const R = (L * L / 4 + H * H) / (2 * H);
    const Cc = mid.clone().sub(eUp.clone().multiplyScalar(R - H));
    const c = L / 2;
    const phiA = Math.atan2(0 - (H - R), -c);
    const phiB = Math.atan2(0 - (H - R), c);
    for (let i = 0; i <= segments; i++) {
      const t = i / segments; const phi = phiA + (phiB - phiA) * t;
      out.push(Cc.clone().add(fwd.clone().multiplyScalar(R * Math.cos(phi))).add(eUp.clone().multiplyScalar(R * Math.sin(phi))));
    }
  } else if (rec.shape === 'parabola') {
    for (let i = 0; i <= segments; i++) { const t = i / segments; const s = 2 * t - 1; out.push(mk(0, H * (1 - s * s), A.clone().add(fwd.clone().multiplyScalar(t * L)))); }
  } else {
    // catenary
    const denom = Math.cosh(1) - 1;
    for (let i = 0; i <= segments; i++) {
      const t = i / segments; const s = 2 * t - 1;
      const up = H * (1 - (Math.cosh(s) - 1) / denom);
      out.push(mid.clone().add(fwd.clone().multiplyScalar((L / 2) * s)).add(eUp.clone().multiplyScalar(up)));
    }
  }
  // force exact pinned endpoints
  out[0]!.copy(A); out[out.length - 1]!.copy(B);
  return out;
}

function projectPerp(v: THREE.Vector3, axisUnit: THREE.Vector3): THREE.Vector3 {
  return v.clone().sub(axisUnit.clone().multiplyScalar(v.dot(axisUnit)));
}

function axisVec3(axis: Axis): THREE.Vector3 {
  return axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
}

/** apply a world-space transform `W` to a node, converting into its local (parent) space. */
function applyWorldTransform(owner: SceneNode, W: THREE.Matrix4): void {
  const pw = owner.parent ? worldMatrix(owner.parent) : new THREE.Matrix4();
  const oldWorld = worldMatrix(owner);
  const newWorld = W.clone().multiply(oldWorld);
  const inv = pw.clone().invert();
  owner.matrix.copy(inv.multiply(newWorld));
}

function targetPointWorld(t: LinkTarget): THREE.Vector3 {
  if (t.point) return t.point.clone();
  if (t.anchorNode) return anchorWorld(t.anchorNode, t.anchor);
  return new THREE.Vector3();
}

/** target anchor world frame; `at:` literal -> default orientation. */
function targetFrameWorld(t: LinkTarget): AnchorFrame {
  if (t.point) return { p: t.point.clone(), dir: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1) };
  if (t.anchorNode) return anchorFrameWorld(t.anchorNode, t.anchor);
  return { p: new THREE.Vector3(), dir: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1) };
}

/** local-space AABB of a node's own geometry (mesh geometry; group local children union). */
function localBBoxOf(n: SceneNode): THREE.Box3 | null {
  const box = new THREE.Box3();
  let any = false;
  const walk = (node: SceneNode, m: THREE.Matrix4): void => {
    if (node.kind === 'mesh') {
      const g = node.geometry; if (!g.boundingBox) g.computeBoundingBox();
      if (g.boundingBox) { const bb = g.boundingBox.clone().applyMatrix4(m); box.union(bb); any = true; }
    } else {
      for (const c of node.children) walk(c, m.clone().multiply(c.matrix));
    }
  };
  if (n.kind === 'mesh') {
    const g = n.geometry; if (!g.boundingBox) g.computeBoundingBox();
    if (g.boundingBox) { box.copy(g.boundingBox); any = true; }
  } else {
    for (const c of n.children) walk(c, c.matrix.clone());
  }
  return any ? box : null;
}

function fail(kind: ContractKind, line: number, col: number, message: string): ContractResult {
  return { passed: false, kind, line, col, message: `${message} FAILED` };
}

// ---- mesh collection for verifiers ----

function meshesOf(r: ResolvedRef | undefined, roots: SceneNode[]): SceneNode[] {
  if (!r) return [];
  if (r.type === 'scene') { const out: SceneNode[] = []; for (const root of roots) collectMeshes(root, out); return out; }
  if (r.type === 'missing' || r.type === 'point') return [];
  return collectMeshes(r.node);
}

function nodeOf(r: ResolvedRef | undefined, roots: SceneNode[]): SceneNode | null {
  if (!r) return null;
  if (r.type === 'scene') return null;
  if (r.type === 'missing' || r.type === 'point') return null;
  void roots; return r.node;
}

function meshTrisOf(r: ResolvedRef | undefined, roots: SceneNode[]): WorldTri[] {
  const meshes = meshesOf(r, roots); const out: WorldTri[] = [];
  for (const m of meshes) { for (const t of meshWorldTriangles(m, worldMatrix(m))) out.push(t); }
  return out;
}

// ---- verify_connected BFS ----

function connectivityCheck(meshes: SceneNode[], tol: number, linkedPairs: Array<[SceneNode, SceneNode]>): { reached: number; floating: string[] } {
  const N = meshes.length; if (N === 0) return { reached: 0, floating: [] };
  const idx = new Map<SceneNode, number>(); meshes.forEach((m, i) => idx.set(m, i));
  // world triangles + AABB per mesh, extracted once outside any pair loop
  const tris = meshes.map((m) => meshWorldTriangles(m, worldMatrix(m)));
  const boxes = tris.map((t) => trisAABB(t));

  // Union-Find over leaf meshes.
  const parent = Array.from({ length: N }, (_, i) => i);
  const rank = new Array<number>(N).fill(0);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) { parent[r] = parent[parent[r]!]!; r = parent[r]!; }
    return r;
  };
  const union = (a: number, b: number): void => {
    let ra = find(a); let rb = find(b); if (ra === rb) return;
    if (rank[ra]! < rank[rb]!) { const tmp = ra; ra = rb; rb = tmp; }
    parent[rb] = ra;
    if (rank[ra] === rank[rb]) rank[ra] = rank[ra]! + 1;
  };

  // linked pairs first (`link` / `link_span`)
  for (const [a, b] of linkedPairs) {
    const i = idx.get(a); const j = idx.get(b);
    if (i !== undefined && j !== undefined && i !== j) union(i, j);
  }

  // physical touch within tol. AABB separation <= eps is equivalent to `aabbOverlap(..., eps)`.
  // If separation > eps, no exact surface distance <= eps and no triangle intersection is possible.
  const epsTol = tol + 1e-9;
  for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
    if (find(i) === find(j)) continue;                       // already connected; skips most pairs
    const bi = boxes[i]; const bj = boxes[j]; if (!bi || !bj) continue;
    if (aabbSeparation(bi, bj) <= epsTol) union(i, j);
  }

  // roots: lowest world minY (same as previous BFS)
  let lowest = Infinity; for (const b of boxes) if (b && b.min.y < lowest) lowest = b.min.y;
  const roots: number[] = [];
  for (let i = 0; i < N; i++) { const b = boxes[i]; if (b && b.min.y <= lowest + 1e-5) roots.push(i); }
  if (roots.length === 0 && N > 0) roots.push(0);

  const rootComponents = new Set<number>();
  for (const r of roots) rootComponents.add(find(r));
  let reached = 0;
  const floating: string[] = [];
  for (let i = 0; i < N; i++) {
    if (rootComponents.has(find(i))) reached++;
    else floating.push(meshes[i]!.name ?? meshes[i]!.kind);
  }
  return { reached, floating };
}

// ===================== B3D v4 node geometry properties (Phase-3 read-only) =====================

export const NODE_PROP_LIST = ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ', 'width', 'height', 'depth', 'cx', 'cy', 'cz', 'tris'] as const;

export function readNodeProp(node: SceneNode, prop: NodeProp): number {
  if (prop === 'tris') { let t = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') t += triangleCount(n.geometry); else n.children.forEach(w); }; w(node); return t; }
  const bb = worldBBox(node);
  if (!boxValid(bb)) throw new DslError(`node has no geometry for property '${prop}'`, 0, 1, 'semantic');
  const { min, max } = bb;
  switch (prop) {
    case 'minX': return min.x; case 'maxX': return max.x;
    case 'minY': return min.y; case 'maxY': return max.y;
    case 'minZ': return min.z; case 'maxZ': return max.z;
    case 'width': return max.x - min.x; case 'height': return max.y - min.y; case 'depth': return max.z - min.z;
    case 'cx': return (min.x + max.x) / 2; case 'cy': return (min.y + max.y) / 2; case 'cz': return (min.z + max.z) / 2;
    default: throw new DslError(`unknown node property '${prop}'`, 0, 1, 'semantic');
  }
}

/** Phase-1 rewrite: capture concrete scene node onto every `nodeProp` inside an `assert`. */
function rewriteNodeProps(e: Expr, scope: Scope, line: number): Expr {
  switch (e.kind) {
    case 'num': case 'var': return e;
    case 'unary': return { kind: 'unary', op: e.op, arg: rewriteNodeProps(e.arg, scope, line) };
    case 'bin': return { kind: 'bin', op: e.op, left: rewriteNodeProps(e.left, scope, line), right: rewriteNodeProps(e.right, scope, line) };
    case 'call': return { kind: 'call', name: e.name, args: e.args.map((a) => rewriteNodeProps(a, scope, line)), line: e.line, ...(e.col !== undefined ? { col: e.col } : {}) };
    case 'nodeProp': {
      // resolve concrete node at call site (capture per for-iteration); unknown -> leave unresolved (contract fails, not throw)
      const node = resolveNodePath(e.path, scope);
      const base: { kind: 'nodeProp'; path: string[]; prop: NodeProp; line: number; col?: number; node?: unknown } =
        { kind: 'nodeProp', path: e.path, prop: e.prop, line: e.line, ...(e.col !== undefined ? { col: e.col } : {}) };
      if (node) base.node = node;
      void line; return base;
    }
    // B3D v5 total over new Expr kinds
    case 'list': return { kind: 'list', items: e.items.map((a) => rewriteNodeProps(a, scope, line)), line: e.line, ...(e.col !== undefined ? { col: e.col } : {}) };
    case 'index': return { kind: 'index', obj: rewriteNodeProps(e.obj, scope, line), index: rewriteNodeProps(e.index, scope, line), line: e.line, ...(e.col !== undefined ? { col: e.col } : {}) };
    case 'member': return { kind: 'member', obj: rewriteNodeProps(e.obj, scope, line), prop: e.prop, line: e.line, ...(e.col !== undefined ? { col: e.col } : {}) };
  }
}

function resolveNodePath(path: string[], scope: Scope): SceneNode | undefined {
  if (path.length === 0) return undefined;
  const head = findNode(scope, path[0]!); if (!head) return undefined;
  if (path.length === 1) return head;
  const chain = resolveChain(path, scope, 0);
  if (chain.type === 'anchor' || chain.type === 'node') return chain.node;
  // try descendant for `node.child.prop`
  const childPath = path.slice(0, -1);   // last segment was the prop
  const cp = resolveChain(childPath, scope, 0);
  if (cp.type === 'anchor' || cp.type === 'node') return cp.node;
  return undefined;
}

// ===================== B3D v5 create-block execution (pure, no scene) =====================

interface CreateAcc { verts: number[]; tris: Tri[]; child: Scope; }

/** `vert(...)` append + return index. */
function createVert(acc: CreateAcc, interp: Interpreter, coords: Expr[], line: number): number {
  let cx: number; let cy: number; let cz: number;
  if (coords.length === 1) {
    // `vert(vec3expr)`
    const vv = asVec3(evalValue(coords[0]!, acc.child.vars, acc.child.fnEnv), 'vert', line);
    cx = vv[0]; cy = vv[1]; cz = vv[2];
  } else {
    const c = coords.map((e) => evalFinite(e, acc.child.vars, line, acc.child.fnEnv));
    if (c.length !== 3) throw new DslError(`vert expects 3 components or vec3`, line, 1, 'semantic');
    cx = c[0]!; cy = c[1]!; cz = c[2]!;
  }
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) throw new DslError(`vert has non-finite coordinate`, line, 1, 'semantic');
  const idx = acc.verts.length / 3;
  if (idx + 1 > MAX_CREATE_VERTS) throw new DslError(`create mesh exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');
  acc.verts.push(cx, cy, cz);
  void interp;
  return idx;
}

function validateTriIndices(vertCount: number, ids: number[], line: number): void {
  for (const i of ids) {
    if (!Number.isInteger(i)) throw new DslError(`tri/quad index must be integer, got ${i}`, line, 1, 'semantic');
    if (i < 0 || i >= vertCount) throw new DslError(`tri/quad index ${i} out of range [0, ${vertCount})`, line, 1, 'semantic');
  }
  if (new Set(ids).size !== ids.length) throw new DslError(`tri/quad indices must be distinct, got [${ids.join(',')}]`, line, 1, 'semantic');
}

function pushTriChecked(tris: Tri[], a: number, b: number, c: number, vertCount: number, line: number): void {
  validateTriIndices(vertCount, [a, b, c], line);
  if (tris.length + 1 > MAX_TRIS_PER_NODE) throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE})`, line, 1, 'semantic');
  tris.push({ a, b, c });
}

function execCreateBlock(stmts: CreateStmtInner[], acc: CreateAcc, interp: Interpreter, line: number): void {
  for (const s of stmts) execCreateStmt(s, acc, interp, line);
}

function execCreateStmt(s: CreateStmtInner, acc: CreateAcc, interp: Interpreter, line: number): void {
  const scope = acc.child;
  switch (s.kind) {
    case 'let': {
      // `let v0:int = vert(...)` -> create vert + bind index
      if (s.expr.kind === 'call' && s.expr.name === 'vert') { const idx = createVert(acc, interp, s.expr.args, s.expr.line ?? s.line); scope.vars.set(s.name, cloneValue(applyType(s.type, dnum(idx), `let ${s.name}`, s.line))); return; }
      const v = evalValue(s.expr, scope.vars, scope.fnEnv); scope.vars.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line))); return;
    }
    case 'push': { pushInScope(scope.vars, s.name, evalValue(s.expr, scope.vars, scope.fnEnv), s.line); return; }
    case 'if': { if (asNumber(evalValue(s.cond, scope.vars, scope.fnEnv)) !== 0) execCreateBlock(s.then, acc, interp, line); else if (s.else) execCreateBlock(s.else, acc, interp, line); return; }
    case 'for': {
      const start = asNumber(evalValue(s.start, scope.vars, scope.fnEnv)); const end = asNumber(evalValue(s.end, scope.vars, scope.fnEnv));
      const step = s.step ? asNumber(evalValue(s.step, scope.vars, scope.fnEnv)) : 1;
      const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
      const had = scope.vars.has(s.name); const saved = scope.vars.get(s.name);
      try { for (const v of values) { scope.vars.set(s.name, dnum(v)); execCreateBlock(s.body, acc, interp, line); } }
      finally { if (had) scope.vars.set(s.name, saved!); else scope.vars.delete(s.name); }
      return;
    }
    case 'vert': { createVert(acc, interp, s.coords, s.line); return; }
    case 'tri': {
      const i0 = asInt(evalValue(s.i0, scope.vars, scope.fnEnv), 'tri', s.line);
      const i1 = asInt(evalValue(s.i1, scope.vars, scope.fnEnv), 'tri', s.line);
      const i2 = asInt(evalValue(s.i2, scope.vars, scope.fnEnv), 'tri', s.line);
      pushTriChecked(acc.tris, i0, i1, i2, acc.verts.length / 3, s.line); return;
    }
    case 'quad': {
      const i0 = asInt(evalValue(s.i0, scope.vars, scope.fnEnv), 'quad', s.line);
      const i1 = asInt(evalValue(s.i1, scope.vars, scope.fnEnv), 'quad', s.line);
      const i2 = asInt(evalValue(s.i2, scope.vars, scope.fnEnv), 'quad', s.line);
      const i3 = asInt(evalValue(s.i3, scope.vars, scope.fnEnv), 'quad', s.line);
      const vc = acc.verts.length / 3;
      // distinct per triangle + per quad
      if (new Set([i0, i1, i2, i3]).size !== 4) throw new DslError(`quad indices must be distinct`, s.line, 1, 'semantic');
      pushTriChecked(acc.tris, i0, i1, i2, vc, s.line); pushTriChecked(acc.tris, i0, i2, i3, vc, s.line); return;
    }
    case 'point': { /* surface `point vec3` alias handled in evalSurfaceCell; no-op in mesh */ return; }
    case 'return': { throw new DslError(`return not valid in create mesh block`, s.line, 1, 'semantic'); }
    case 'ring': { throw new DslError(`ring not valid in create mesh block`, s.line, 1, 'semantic'); }
  }
}

class CreateReturn { constructor(public readonly value: readonly [number, number, number]) {} }

/** `create surface` per-cell executor; ends with return vec3Expr or point vec3Expr. */
function evalSurfaceCell(stmts: CreateStmtInner[], scope: Scope, line: number): readonly [number, number, number] {
  try {
    execSurface(stmts, scope, line);
    throw new DslError(`create surface cell fell off end without 'return vec3Expr'`, line, 1, 'semantic');
  } catch (sig) {
    if (sig instanceof CreateReturn) return sig.value;
    throw sig;
  }
}

function execSurface(stmts: CreateStmtInner[], scope: Scope, line: number): void {
  for (const s of stmts) {
    switch (s.kind) {
      case 'let': { const v = evalValue(s.expr, scope.vars, scope.fnEnv); scope.vars.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line))); break; }
      case 'push': { pushInScope(scope.vars, s.name, evalValue(s.expr, scope.vars, scope.fnEnv), s.line); break; }
      case 'if': { if (asNumber(evalValue(s.cond, scope.vars, scope.fnEnv)) !== 0) execSurface(s.then, scope, line); else if (s.else) execSurface(s.else, scope, line); break; }
      case 'for': {
        const start = asNumber(evalValue(s.start, scope.vars, scope.fnEnv)); const end = asNumber(evalValue(s.end, scope.vars, scope.fnEnv));
        const step = s.step ? asNumber(evalValue(s.step, scope.vars, scope.fnEnv)) : 1;
        const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
        const had = scope.vars.has(s.name); const saved = scope.vars.get(s.name);
        try { for (const v of values) { scope.vars.set(s.name, dnum(v)); execSurface(s.body, scope, line); } }
        finally { if (had) scope.vars.set(s.name, saved!); else scope.vars.delete(s.name); }
        break;
      }
      case 'point': { // `point vec3Expr` alias for `return vec3Expr`
        const vv = asVec3(evalValue({ kind: 'call', name: 'vec3', args: s.coords, line: s.line }, scope.vars, scope.fnEnv), 'create surface point', s.line);
        throw new CreateReturn([vv[0], vv[1], vv[2]]);
      }
      case 'return': { const v = evalValue(s.expr, scope.vars, scope.fnEnv); const vv = asVec3(v, 'create surface return', s.line); throw new CreateReturn([vv[0], vv[1], vv[2]]); }
      default: break;
    }
  }
}

// loft ring collector
function execLoftBlock(stmts: CreateStmtInner[], scope: Scope, interp: Interpreter, rings: number[][][], line: number): void {
  for (const s of stmts) {
    switch (s.kind) {
      case 'let': { const v = evalValue(s.expr, scope.vars, scope.fnEnv); scope.vars.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line))); break; }
      case 'push': { pushInScope(scope.vars, s.name, evalValue(s.expr, scope.vars, scope.fnEnv), s.line); break; }
      case 'if': { if (asNumber(evalValue(s.cond, scope.vars, scope.fnEnv)) !== 0) execLoftBlock(s.then, scope, interp, rings, line); else if (s.else) execLoftBlock(s.else, scope, interp, rings, line); break; }
      case 'for': {
        const start = asNumber(evalValue(s.start, scope.vars, scope.fnEnv)); const end = asNumber(evalValue(s.end, scope.vars, scope.fnEnv));
        const step = s.step ? asNumber(evalValue(s.step, scope.vars, scope.fnEnv)) : 1;
        const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
        const had = scope.vars.has(s.name); const saved = scope.vars.get(s.name);
        try { for (const v of values) { scope.vars.set(s.name, dnum(v)); execLoftBlock(s.body, scope, interp, rings, line); } }
        finally { if (had) scope.vars.set(s.name, saved!); else scope.vars.delete(s.name); }
        break;
      }
      case 'ring': {
        const v = evalValue(s.ring, scope.vars, scope.fnEnv);
        const list = asList(v, 'ring', s.line);
        const ring: number[][] = list.map((item, i) => { const vv = asVec3(item, `ring[${i}]`, s.line); return [vv[0], vv[1], vv[2]]; });
        if (ring.length < 3) throw new DslError(`loft ring must have >= 3 points, got ${ring.length}`, s.line, 1, 'semantic');
        if (rings.length > 0 && ring.length !== rings[0]!.length) throw new DslError(`loft ring has ${ring.length} points; expected ${rings[0]!.length}`, s.line, 1, 'semantic');
        rings.push(ring); break;
      }
      default: break;
    }
  }
}

// ===================== B3D v5.5 sculpt_curve / remesh / dyntopo helpers =====================

export const MAX_STROKE_STEPS = 128;
const SCULPT_CURVE_KEYS = new Set(['mode', 'points', 'radius', 'strength', 'falloff', 'steps', 'symmetry', 'dir', 'clamp', 'accumulate']);
const REMESH_KEYS = new Set(['mode', 'targetLength', 'iterations', 'project', 'voxelSize', 'smoothIters', 'smooth']);
const DYNTOPO_KEYS = new Set(['enable', 'method', 'mode', 'detail', 'resolution', 'flood']);

function defaultDyntopo(): DyntopoState { return { enable: false, method: 'subdivide_collapse', mode: 'constant', detail: DYNTOPO_DEFAULT_DETAIL }; }

function localWorldTris(g: THREE.BufferGeometry): WorldTri[] {
  const pos = g.getAttribute('position'); const idx = g.getIndex(); const out: WorldTri[] = [];
  const at = (i: number): THREE.Vector3 => new THREE.Vector3(pos!.getX(i), pos!.getY(i), pos!.getZ(i));
  const N = idx ? idx.count : (pos?.count ?? 0);
  for (let i = 0; i + 2 < N; i += 3) { const ia = idx ? idx.getX(i) : i; const ib = idx ? idx.getX(i + 1) : i + 1; const ic = idx ? idx.getX(i + 2) : i + 2; out.push({ a: at(ia), b: at(ib), c: at(ic) }); }
  return out;
}

function totalMeshTris(nodes: SceneNode[]): number { let t = 0; for (const n of nodes) { for (const m of collectMeshes(n)) { if (m.kind === 'mesh') t += triangleCount(m.geometry); } } return t; }

// ===================== B3D v5.5 create sdf lowering =====================

interface SdfEmitted { node: SdfNode; blend: 'union' | 'subtract' | 'intersect'; k: number; }

function combineSdf(emitted: SdfEmitted[], defaultBlend: 'union' | 'subtract' | 'intersect', accumK: number): SdfNode | null {
  let acc: SdfNode | null = null;
  for (const e of emitted) {
    if (acc === null) { acc = e.node; continue; }
    const blend = e.blend ?? defaultBlend;
    const k = e.k ?? accumK;
    if (blend === 'union') acc = { op: 'union', k, children: [acc, e.node] };
    else if (blend === 'subtract') acc = { op: 'subtract', k, children: [acc, e.node] };
    else acc = { op: 'intersect', k, children: [acc, e.node] };
  }
  return acc;
}

function runSdfBlock(stmts: SdfStmt[], scope: Scope, interp: Interpreter): SdfEmitted[] {
  const out: SdfEmitted[] = [];
  const local = interp['makeScope'](scope, scope.material, scope.fnEnv);
  // share incoming scope vars (read) + child mutations
  local.vars = new Map(scope.vars);
  for (const s of stmts) runSdfStmt(s, local, interp, out);
  return out;
}

function runSdfStmt(s: SdfStmt, scope: Scope, interp: Interpreter, out: SdfEmitted[]): void {
  switch (s.kind) {
    case 'let': {
      const v = evalValue(s.expr, scope.vars, scope.fnEnv);
      scope.vars.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line))); return;
    }
    case 'push': { pushInScope(scope.vars, s.name, evalValue(s.expr, scope.vars, scope.fnEnv), s.line); return; }
    case 'if': {
      if (asNumber(evalValue(s.cond, scope.vars, scope.fnEnv)) !== 0) { for (const c of s.then) runSdfStmt(c, scope, interp, out); }
      else if (s.else) { for (const c of s.else) runSdfStmt(c, scope, interp, out); } return;
    }
    case 'for': {
      const start = asNumber(evalValue(s.start, scope.vars, scope.fnEnv)); const end = asNumber(evalValue(s.end, scope.vars, scope.fnEnv));
      const step = s.step ? asNumber(evalValue(s.step, scope.vars, scope.fnEnv)) : 1;
      const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
      const had = scope.vars.has(s.name); const saved = scope.vars.get(s.name);
      try { for (const v of values) { scope.vars.set(s.name, dnum(v)); for (const c of s.body) runSdfStmt(c, scope, interp, out); } }
      finally { if (had) scope.vars.set(s.name, saved!); else scope.vars.delete(s.name); } return;
    }
    case 'prim': { out.push(lowerSdfPrim(s, scope, interp)); return; }
    case 'union': case 'subtract': case 'intersect': {
      const k = s.smooth ? asNumber(evalValue(s.smooth, scope.vars, scope.fnEnv)) : 0;
      const children = runSdfBlock(s.children, scope, interp).map((e) => e.node);
      const op = s.kind;
      let node: SdfNode;
      if (op === 'union') node = { op: 'union', k, children };
      else if (op === 'subtract') node = { op: 'subtract', k, children };
      else node = { op: 'intersect', k, children };
      out.push({ node, blend: 'union', k: 0 }); return;
    }
    case 'displace': {
      const strength = asNumber(evalValue(s.strength, scope.vars, scope.fnEnv));
      const scale = asNumber(evalValue(s.scale, scope.vars, scope.fnEnv));
      const seed = asNumber(evalValue(s.seed, scope.vars, scope.fnEnv));
      const children = runSdfBlock(s.children, scope, interp).map((e) => e.node);
      const child: SdfNode = children.length === 1 ? children[0]! : { op: 'union', k: 0, children };
      out.push({ node: { op: 'displace', strength, scale, seed, child }, blend: 'union', k: 0 }); return;
    }
    // ---- B3D v5.6e combinators ----
    case 'mirror': {
      const k = s.smooth ? asNumber(evalValue(s.smooth, scope.vars, scope.fnEnv)) : 0;
      const child = sdfWrapChild(runSdfBlock(s.children, scope, interp).map((e) => e.node), `sdf_mirror`, s.line);
      out.push({ node: { op: 'mirror', axis: s.axis, k, child }, blend: 'union', k: 0 }); return;
    }
    case 'shell': {
      const thickness = asNumber(evalValue(s.thickness, scope.vars, scope.fnEnv));
      if (!(thickness > 0) || !Number.isFinite(thickness)) throw new DslError(`sdf_shell thickness must be > 0, got ${thickness}`, s.line, 1, 'semantic');
      const child = sdfWrapChild(runSdfBlock(s.children, scope, interp).map((e) => e.node), `sdf_shell`, s.line);
      out.push({ node: { op: 'shell', thickness, child }, blend: 'union', k: 0 }); return;
    }
    case 'round': {
      const radius = asNumber(evalValue(s.radius, scope.vars, scope.fnEnv));
      const child = sdfWrapChild(runSdfBlock(s.children, scope, interp).map((e) => e.node), `sdf_round`, s.line);
      out.push({ node: { op: 'round', radius, child }, blend: 'union', k: 0 }); return;
    }
    case 'offset': {
      const amount = asNumber(evalValue(s.amount, scope.vars, scope.fnEnv));
      const child = sdfWrapChild(runSdfBlock(s.children, scope, interp).map((e) => e.node), `sdf_offset`, s.line);
      out.push({ node: { op: 'offset', amount, child }, blend: 'union', k: 0 }); return;
    }
  }
}

/** wrap SDF combinator children: 0 -> DslError; 1 -> child; >1 -> union. */
function sdfWrapChild(children: SdfNode[], what: string, line: number): SdfNode {
  if (children.length === 0) throw new DslError(`${what} requires at least one child`, line, 1, 'semantic');
  if (children.length === 1) return children[0]!;
  return { op: 'union', k: 0, children };
}

const SDF_DEG = Math.PI / 180;

function lowerSdfPrim(s: Extract<SdfStmt, { kind: 'prim' }>, scope: Scope, interp: Interpreter): SdfEmitted {
  const line = s.line;
  const params = s.params;
  const P = (key: string): import('./ast').Param | undefined => params.find((x) => x.key === key);
  const num = (key: string, dflt: number): number => { const p = P(key); if (!p) return dflt; return pnum(p, scope, interp, line); };
  const has = (key: string): boolean => P(key) !== undefined;
  const vec = (key: string, dflt: [number, number, number]): [number, number, number] => {
    const p = P(key); if (!p) return dflt;
    if (p.value.kind === 'vec') return [evalFinite(p.value.value[0]!, scope.vars, line, scope.fnEnv), evalFinite(p.value.value[1]!, scope.vars, line, scope.fnEnv), evalFinite(p.value.value[2]!, scope.vars, line, scope.fnEnv)];
    const v = asVec3(evalValue(p.value.kind === 'expr' ? p.value.expr : { kind: 'num', value: 0 }, scope.vars, scope.fnEnv), key, line); return [v[0], v[1], v[2]];
  };
  const center = vec('center', [0, 0, 0]);

  let node: SdfNode;
  switch (s.prim) {
    case 'sd_sphere': node = { op: 'sphere', center, radius: num('radius', 1) }; break;
    case 'sd_ellipsoid': node = { op: 'ellipsoid', center, radii: vec('radii', [1, 1, 1]) }; break;
    case 'sd_box': node = { op: 'box', center, size: vec('size', [1, 1, 1]), round: num('round', 0) }; break;
    case 'sd_capsule': {
      const a = vec('a', [0, 0, 0]); const b = vec('b', [0, 1, 0]); const radius = num('radius', 0.25); const radiusB = num('radiusB', radius);
      node = { op: 'capsule', a, b, radius, radiusB }; break;
    }
    case 'sd_torus': {
      const axisP = P('axis'); const axis = (axisP?.value.kind === 'ident' ? axisP.value.value : 'y') as 'x' | 'y' | 'z';
      node = { op: 'torus', center, major: num('major', 1), minor: num('minor', 0.25), axis: axis === 'x' || axis === 'y' || axis === 'z' ? axis : 'y' }; break;
    }
    case 'sd_cone': { const a = vec('a', [0, 0, 0]); const b = vec('b', [0, 1, 0]); node = { op: 'cone', a, b, rA: num('rA', 0.5), rB: num('rB', 0) }; break; }
    case 'sd_plane': node = { op: 'plane', point: vec('point', [0, 0, 0]), normal: vec('normal', [0, 1, 0]) }; break;
    case 'sd_chain': {
      const pp = P('points'); const ptsList = pp ? asList(evalValue(pp.value.kind === 'expr' ? pp.value.expr : { kind: 'num', value: 0 }, scope.vars, scope.fnEnv), 'sd_chain points', line) : [];
      const points: V3[] = ptsList.map((it, i) => { const vv = asVec3(it, `sd_chain points[${i}]`, line); return [vv[0], vv[1], vv[2]] as V3; });
      // radii: list_of_float | float
      let radii: number[];
      const rp = P('radii');
      if (!rp) radii = points.map(() => 0);
      else { const rv = evalValue(rp.value.kind === 'expr' ? rp.value.expr : { kind: 'num', value: 0 }, scope.vars, scope.fnEnv);
        if (rv.kind === 'list') radii = rv.value.map((x, i) => asNumber(x, `sd_chain radii[${i}]`, line));
        else { const r = asNumber(rv, 'sd_chain radii', line); radii = points.map(() => r); } }
      const smooth = num('smooth', 0);
      node = { op: 'chain', points, radii, smooth }; break;
    }
    case 'sd_mesh': {
      // resolve existing node ref
      const ref = s.nodeRef; const sceneNode = resolveSdfMeshNode(ref, scope);
      const tris = collectMeshTrisWorld(sceneNode);
      const bvh = buildTriangleBVH(tris);
      node = { op: 'mesh', bvh, offset: num('offset', 0) }; break;
    }
    case 'sd_curve': {
      node = lowerSdCurve(scope, P, line); break;
    }
  }
  // optional transforms at/rot/scale
  if (has('at') || has('rot') || has('scale')) {
    const at = vec('at', [0, 0, 0]);
    const rot = vec('rot', [0, 0, 0]);
    const scaleP = P('scale'); let sx = 1; let sy = 1; let sz = 1;
    if (scaleP) {
      if (scaleP.value.kind === 'vec') { sx = evalFinite(scaleP.value.value[0]!, scope.vars, line, scope.fnEnv); sy = evalFinite(scaleP.value.value[1]!, scope.vars, line, scope.fnEnv); sz = evalFinite(scaleP.value.value[2]!, scope.vars, line, scope.fnEnv); }
      else { const v = pnum(scaleP, scope, interp, line); sx = v; sy = v; sz = v; }
    }
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rot[0] * SDF_DEG, rot[1] * SDF_DEG, rot[2] * SDF_DEG, 'XYZ'));
    const m = new THREE.Matrix4().compose(new THREE.Vector3(at[0], at[1], at[2]), q, new THREE.Vector3(sx, sy, sz));
    const inv = m.clone().invert();
    const scaleMin = Math.min(Math.abs(sx), Math.abs(sy), Math.abs(sz)) || 1;
    node = { op: 'transform', m, inv, scaleMin, child: node };
  }
  // per-primitive blend + smooth
  const blendP = P('blend');
  let blend: 'union' | 'subtract' | 'intersect' = 'union';
  if (blendP?.value.kind === 'ident') blend = blendP.value.value === 'subtract' || blendP.value.value === 'intersect' ? blendP.value.value : 'union';
  else if (blendP?.value.kind === 'expr' && blendP.value.expr.kind === 'var') { const n = blendP.value.expr.name; blend = n === 'subtract' || n === 'intersect' ? n : 'union'; }
  const k = num('smooth', 0);
  return { node, blend: blend === 'subtract' || blend === 'intersect' ? blend : 'union', k };
}

const SD_CURVE_MAX_SAMPLES = 128;
const SD_CURVE_DEFAULT_SAMPLES = 24;

/** B3D v5.6e `sd_curve`: CatmullRomCurve3 spline -> smooth capsule-chain (`op:'chain'`). */
function lowerSdCurve(
  scope: Scope,
  P: (key: string) => import('./ast').Param | undefined,
  line: number,
): SdfNode {
  const numP = (key: string, dflt: number): number => {
    const p = P(key); if (!p) return dflt;
    if (p.value.kind === 'expr') return evalFinite(p.value.expr, scope.vars, line, scope.fnEnv);
    if (p.value.kind === 'bool') return p.value.value ? 1 : 0;
    throw new DslError(`sd_curve expected numeric value for '${key}'`, line, 1, 'semantic');
  };
  // points: list_of_vec3 (>=2, finite)
  const pp = P('points');
  if (!pp) throw new DslError(`sd_curve requires points:list_of_vec3`, line, 1, 'semantic');
  const ptsList = asList(evalValue(pp.value.kind === 'expr' ? pp.value.expr : { kind: 'num', value: 0 }, scope.vars, scope.fnEnv), 'sd_curve points', line);
  if (ptsList.length < 2) throw new DslError(`sd_curve requires >= 2 vec3 points, got ${ptsList.length}`, line, 1, 'semantic');
  const points: THREE.Vector3[] = ptsList.map((it, i) => { const vv = asVec3(it, `sd_curve points[${i}]`, line); return new THREE.Vector3(vv[0], vv[1], vv[2]); });
  for (const pt of points) { if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) throw new DslError(`sd_curve non-finite point`, line, 1, 'semantic'); }
  // radii: list_of_float | float (non-empty, finite)
  const m = points.length;
  let radiiKnots: number[];
  const rp = P('radii');
  if (!rp) { radiiKnots = points.map(() => 0); }
  else {
    const rv = evalValue(rp.value.kind === 'expr' ? rp.value.expr : { kind: 'num', value: 0 }, scope.vars, scope.fnEnv);
    if (rv.kind === 'list') {
      if (rv.value.length === 0) throw new DslError(`sd_curve radii must be non-empty`, line, 1, 'semantic');
      radiiKnots = rv.value.map((x, i) => asNumber(x, `sd_curve radii[${i}]`, line));
    } else { const r = asNumber(rv, 'sd_curve radii', line); radiiKnots = points.map(() => r); }
  }
  for (let i = 0; i < radiiKnots.length; i++) { if (!Number.isFinite(radiiKnots[i]!)) throw new DslError(`sd_curve radii[${i}] non-finite`, line, 1, 'semantic'); }
  // samples: finite >=2, clamp <=128
  let samples = Math.floor(numP('samples', SD_CURVE_DEFAULT_SAMPLES));
  if (!Number.isFinite(samples)) throw new DslError(`sd_curve samples non-finite`, line, 1, 'semantic');
  if (samples < 2) samples = 2;
  if (samples > SD_CURVE_MAX_SAMPLES) samples = SD_CURVE_MAX_SAMPLES;
  const smooth = numP('smooth', 0);
  if (!Number.isFinite(smooth)) throw new DslError(`sd_curve smooth non-finite`, line, 1, 'semantic');

  const curve = new THREE.CatmullRomCurve3(points.map((p) => p.clone()), false);
  const lastKnot = radiiKnots[radiiKnots.length - 1]!;
  const radiusAt = (t: number): number => {
    const span = (m - 1); const x = clamp01(t) * span; const lo = Math.floor(x); const frac = x - lo;
    const a = radiiKnots[Math.min(lo, radiiKnots.length - 1)] ?? lastKnot;
    const b = radiiKnots[Math.min(lo + 1, radiiKnots.length - 1)] ?? lastKnot;
    return a + (b - a) * frac;
  };
  const sampledPoints: V3[] = []; const sampledRadii: number[] = [];
  for (let k = 0; k < samples; k++) {
    const t = k / (samples - 1);
    const pt = curve.getPointAt(t);
    sampledPoints.push([pt.x, pt.y, pt.z]);
    sampledRadii.push(radiusAt(t));
  }
  return { op: 'chain', points: sampledPoints, radii: sampledRadii, smooth };
}

function pnum(p: import('./ast').Param, scope: Scope, _interp: Interpreter, line: number): number {
  if (p.value.kind === 'expr') return evalFinite(p.value.expr, scope.vars, line, scope.fnEnv);
  if (p.value.kind === 'bool') return p.value.value ? 1 : 0;
  throw new DslError(`expected numeric value for '${p.key}'`, line, 1, 'semantic');
}

function resolveSdfMeshNode(ref: import('./ast').VerifyRef | undefined, scope: Scope): SceneNode {
  if (!ref) throw new DslError(`sd_mesh requires an existing node reference`, 0, 1, 'semantic');
  if (ref.kind === 'node') {
    const chain = resolveChain(ref.path, scope, ref.line);
    if (chain.type === 'node' || chain.type === 'anchor') return chain.node;
    const n = findNode(scope, ref.path[0]!); if (n) return n;
  }
  throw new DslError(`sd_mesh: unknown node reference`, ref.line, ref.col, 'semantic');
}

function collectMeshTrisWorld(node: SceneNode): WorldTri[] {
  const meshes = collectMeshes(node); const out: WorldTri[] = [];
  for (const m of meshes) { for (const t of meshWorldTriangles(m, worldMatrix(m))) out.push(t); }
  return out;
}
