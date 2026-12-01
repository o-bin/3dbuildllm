import * as THREE from 'three';
import type {
  Axis, CallArg, ContractKind, DeformType, Expr, Falloff, FnDef, Param, PointBlock, PointStmt, PrimKind,
  SculptMode, Statement, StructParam, VerifyRef,
} from './ast';
import { DslError } from './errors';
import {
  BUILTINS, evalExpr, evalFinite, truthy, boundedRange, MAX_LOOP_ITERS, MAX_FN_DEPTH,
  type FnEnv,
} from './expr';
import { parse } from './parser';
import { buildPrimitive, type PrimitiveParams } from '../geometry/build';
import { buildTube, type TubeParams } from '../geometry/tube';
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
  /** parent in scene forest (set after build); world matrix = root->leaf product. */
  parent?: SceneNode;
}

export interface MeshNode extends BaseNode { kind: 'mesh'; geometry: THREE.BufferGeometry; }
export interface GroupNode extends BaseNode { kind: 'group'; children: SceneNode[]; }
export type SceneNode = MeshNode | GroupNode;

/** B3D v3 scoped node-reference map entry. */
export interface NodeRef { node: SceneNode; }

interface Scope {
  vars: Map<string, number>;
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
  | { type: 'missing'; name: string };

interface PendingContract {
  kind: ContractKind;
  line: number;
  col: number;
  // assert
  assertExpr?: Expr;
  assertVars?: Map<string, number>;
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
}

interface StructDef { name: string; params: StructParam[]; body: Statement[]; line: number; col: number; }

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

    const rootVars = new Map<string, number>();
    const fnEnv: FnEnv = { fns: this.fns, moduleLets: rootVars };
    const scope = this.makeScope(undefined, 'default', fnEnv);
    scope.vars = rootVars; // module-level lets live in root scope vars
    this.runBlock(program, scope, roots);
    return roots;
  }

  /** Two-phase verifier eval: run after full tree + parent links settle. */
  finishContracts(roots: SceneNode[]): ContractResult[] {
    setParents(roots, undefined);
    const out: ContractResult[] = [];
    for (const p of this.pending) out.push(this.evalPending(p));
    this.contracts.length = 0;
    this.contracts.push(...out);
    return out;
  }

  private makeScope(parent: Scope | undefined, material: string, fnEnv: FnEnv): Scope {
    const s: Scope = {
      vars: new Map(parent ? parent.vars : undefined),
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
      case 'let': {
        scope.vars.set(st.name, this.ef(st.expr, scope, st.line));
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
      // ---------------- B3D v3 anchor ----------------
      case 'anchor': {
        this.requireTargets(scope, 'anchor', st.line);
        const p = vec3(st.at, scope, st.line);
        for (const n of scope.current) { n.anchors.set(st.name, p.clone()); registerNodeAnchor(scope, n); }
        return;
      }
      // ---------------- B3D v3 verifiers (two-phase, non-destructive) ----------------
      case 'assert': {
        this.pending.push({ kind: 'assert', line: st.line, col: st.col, assertExpr: st.expr, assertVars: new Map(scope.vars), assertFnEnv: scope.fnEnv });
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
      case 'smooth': { const it = this.ef(st.iterations, scope, st.line); this.applyVertex(scope, st.line, 'smooth', (g) => applySmooth(g, it)); return; }
    }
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
          child.vars.set(st.name, v);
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
      child.vars.set(st.name, v);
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
    const explicit = new Map<string, number>();
    let posIdx = 0; let sawNamed = false;
    for (const arg of st.args as CallArg[]) {
      if (arg.kind === 'pos') {
        if (sawNamed) throw new DslError(`positional argument after named argument in call to '${st.name}'`, line, col, 'semantic');
        if (posIdx >= def.params.length) throw new DslError(`too many arguments for struct '${st.name}' (${def.params.length} params)`, line, col, 'semantic');
        const pname = def.params[posIdx]!.name;
        if (explicit.has(pname)) throw new DslError(`duplicate argument '${pname}' for struct '${st.name}'`, line, col, 'semantic');
        explicit.set(pname, evalFinite(arg.expr, scope.vars, line, scope.fnEnv));
        posIdx++;
      } else {
        sawNamed = true;
        if (!def.params.some((p) => p.name === arg.name)) throw new DslError(`unknown parameter '${arg.name}' for struct '${st.name}'`, arg.line, arg.col, 'semantic');
        if (explicit.has(arg.name)) throw new DslError(`duplicate argument '${arg.name}' for struct '${st.name}'`, arg.line, arg.col, 'semantic');
        explicit.set(arg.name, evalFinite(arg.expr, scope.vars, line, scope.fnEnv));
      }
    }

    const group: GroupNode = {
      kind: 'group',
      matrix: new THREE.Matrix4(),
      material: this.materialFor(scope.material, [], scope, line),
      children: [],
      anchors: new Map(),
      name: st.instanceName ?? st.name,
    };
    registerNode(scope, group.name!, group);

    const child = this.makeScope(scope, scope.material, scope.fnEnv);
    // bind params left-to-right; defaults see caller vars + earlier bound params
    for (const p of def.params) {
      if (explicit.has(p.name)) { child.vars.set(p.name, explicit.get(p.name)!); continue; }
      if (p.default !== undefined) { child.vars.set(p.name, evalFinite(p.default, child.vars, p.line, scope.fnEnv)); continue; }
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
    for (const n of scope.current) { if (n.kind === 'mesh') moved += applySculpt(n.geometry, opts); }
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
    mode: SculptMode; at: THREE.Vector3; radius: number; strength: number; falloff: Falloff;
  } {
    const mode = enumParam(params, 'mode', scope, 'push', line) as SculptMode;
    if (!['push', 'pull', 'smooth', 'pinch'].includes(mode)) throw new DslError(`unknown sculpt mode '${mode}'`, line, 1, 'semantic');
    const atP = findParam(params, 'at');
    if (!atP) throw new DslError(`sculpt requires at:x,y,z`, line, 1, 'semantic');
    const at = vec3Param(atP, scope, line, scope.fnEnv);
    const radius = numParam(params, 'radius', scope, 1, line);
    const strength = numParam(params, 'strength', scope, 1, line);
    const falloff = enumParam(params, 'falloff', scope, 'smooth', line) as Falloff;
    if (falloff !== 'smooth' && falloff !== 'linear') throw new DslError(`unknown falloff '${falloff}'`, line, 1, 'semantic');
    if (radius <= 0) throw new DslError(`sculpt radius must be > 0`, line, 1, 'semantic');
    return { mode, at, radius, strength, falloff };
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
      // mirror anchors on clone (local-space reflection)
      if (clone.kind === 'mesh' || clone.kind === 'group') {
        for (const [k, v] of clone.anchors) clone.anchors.set(k, mirrorVec(v.clone(), axisIdx));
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

  // ---------------- B3D v3 verifier refs + contract eval ----------------
  private resolveRef(ref: VerifyRef, scope: Scope, line: number): ResolvedRef {
    if (ref.kind === 'at') {
      const x = this.ef(ref.x, scope, line); const y = this.ef(ref.y, scope, line); const z = this.ef(ref.z, scope, line);
      return { type: 'point', point: new THREE.Vector3(x, y, z) };
    }
    return resolveChain(ref.path, scope, ref.line);
  }

  private evalPending(p: PendingContract): ContractResult {
    const { kind, line, col } = p;
    if (kind === 'assert') {
      let passed = false; let message = '';
      try {
        const v = evalExpr(p.assertExpr!, p.assertVars!, p.assertFnEnv);
        passed = v !== 0;
        message = passed ? `assert passed (value ${fmtN(v)})` : `assert failed (value ${fmtN(v)}; truthiness requires nonzero)`;
      } catch (e) {
        passed = false; message = `assert threw: ${(e as Error).message}`;
      }
      return { passed, kind, line, col, message };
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

const SCULPT_KEYS = new Set(['mode', 'at', 'radius', 'strength', 'falloff']);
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
  const s: Scope = { vars: new Map(scope.vars), material: scope.material, current: scope.current, nodeRefs: new Map(scope.nodeRefs), fnEnv: scope.fnEnv };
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
    case 'let': { scope.vars.set(s.name, evalFinite(s.expr, scope.vars, s.line, scope.fnEnv)); return; }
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
          const child: Scope = { vars: new Map(scope.vars), material: scope.material, current: scope.current, nodeRefs: scope.nodeRefs, fnEnv: scope.fnEnv };
          child.vars.set(s.name, v);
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
  if (n.kind === 'mesh') {
    const clone: MeshNode = { kind: 'mesh', geometry: cloneGeometry(n.geometry), matrix, material, anchors, ...(n.name === undefined ? {} : { name: n.name }) };
    return clone;
  }
  const clone: GroupNode = { kind: 'group', matrix, material, children: n.children.map((c) => cloneNode(c, c.matrix.clone())), anchors, ...(n.name === undefined ? {} : { name: n.name }) };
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

/** World-space anchor point. */
export function anchorWorld(node: SceneNode, anchor: string): THREE.Vector3 {
  const local = node.anchors.get(anchor) ?? new THREE.Vector3(0, 0, 0);
  return local.clone().applyMatrix4(worldMatrix(node));
}

function refPoint(r: ResolvedRef | undefined): THREE.Vector3 {
  if (!r) throw new DslError(`missing reference`, 0, 1, 'semantic');
  if (r.type === 'point') return r.point.clone();
  if (r.type === 'missing') throw new DslError(`unknown node reference '${r.name}'`, 0, 1, 'semantic');
  if (r.type === 'anchor') return anchorWorld(r.node, r.anchor);
  // node center
  const bb = worldBBox(r.node);
  if (!boxValid(bb)) throw new DslError(`node has no geometry for reference`, 0, 1, 'semantic');
  return bb.min.clone().add(bb.max).multiplyScalar(0.5);
}

function refBBox(r: ResolvedRef | undefined): BBox {
  if (!r) throw new DslError(`missing reference`, 0, 1, 'semantic');
  if (r.type === 'missing') throw new DslError(`unknown node reference '${r.name}'`, 0, 1, 'semantic');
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
