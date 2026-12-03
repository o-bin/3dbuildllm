/** B3D abstract syntax tree. */

/** Binary operators in expressions. v1 `+ - * /` plus v2 `%`, comparisons, logic. */
export type BinOp =
  | '+' | '-' | '*' | '/' | '%'
  | '==' | '!=' | '<' | '<=' | '>' | '>='
  | '&&' | '||';

/** Unary operators. v1 `-`/`+`, v2 adds `!`. */
export type UnaryOp = '-' | '+' | '!';

/** B3D v4 read-only world-space geometric node property (Phase-3 `assert` only). */
export type NodeProp =
  | 'minX' | 'maxX' | 'minY' | 'maxY' | 'minZ' | 'maxZ'
  | 'width' | 'height' | 'depth'
  | 'cx' | 'cy' | 'cz'
  | 'tris';

/** All known node-property names. */
export const NODE_PROPS: ReadonlySet<string> = new Set<NodeProp>([
  'minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ',
  'width', 'height', 'depth', 'cx', 'cy', 'cz', 'tris',
]);

/** `node.prop` reference; `node` (concrete scene node) captured in Phase 1, read in Phase 3. */
export type NodePropRef = { kind: 'nodeProp'; path: string[]; prop: NodeProp; line: number; col?: number; node?: unknown };

/** B3D v5 first-class type annotation names. */
export type DslType = 'int' | 'float' | 'vec3' | 'list';

/** B3D v5 vec3 member access. Disjoint from `NodeProp`. */
export type Vec3Member = 'x' | 'y' | 'z';

export type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'var'; name: string; line: number; col?: number }
  | { kind: 'unary'; op: UnaryOp; arg: Expr }
  | { kind: 'bin'; op: BinOp; left: Expr; right: Expr }
  /** Built-in math call (closed allowlist; resolved in expr.ts, never struct calls). */
  | { kind: 'call'; name: string; args: Expr[]; line: number; col?: number }
  /** B3D v4 `node.prop` read-only world-space geometry (only valid in Phase-3 `assert`). */
  | NodePropRef
  /** B3D v5 list literal `[e1, e2, ...]` / `[]`. */
  | { kind: 'list'; items: Expr[]; line: number; col?: number }
  /** B3D v5 indexing `expr[intIdx]`. */
  | { kind: 'index'; obj: Expr; index: Expr; line: number; col?: number }
  /** B3D v5 vec3 member access `.x` / `.y` / `.z`. */
  | { kind: 'member'; obj: Expr; prop: Vec3Member; line: number; col?: number };

export type ParamValue =
  | { kind: 'expr'; expr: Expr }
  | { kind: 'color'; value: string }
  | { kind: 'ident'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'vec'; value: Expr[] };

export interface Param {
  key: string;
  value: ParamValue;
  line: number;
}

/** B3D v3 pure-function body statement (subset; no scene access). */
export type FnStmt =
  | { kind: 'let'; name: string; expr: Expr; type?: DslType; line: number; col?: number }
  /** B3D v5 `push listIdent expr`; mutates the list variable in current scope; `fn`-pure. */
  | { kind: 'push'; name: string; expr: Expr; line: number; col: number }
  /** `if cond { ... } else if ... else { ... }`. */
  | { kind: 'if'; cond: Expr; then: FnStmt[]; else?: FnStmt[]; line: number; col: number }
  /** bounded `for ident in start..end [step expr] { ... }` / `..=`. */
  | {
      kind: 'for'; name: string; start: Expr; end: Expr; step?: Expr; inclusive: boolean;
      body: FnStmt[]; line: number; col: number;
    }
  /** `return expr`. */
  | { kind: 'return'; expr: Expr; line: number; col?: number };

/** A user-defined pure math function (`fn`). */
export interface FnDef {
  name: string;
  params: StructParam[];
  body: FnStmt[];
  /** B3D v5 optional return type `: int | : float | : vec3 | : list`. */
  returnType?: DslType;
  line: number;
  col: number;
}

/** B3D v3 point-collector statement inside lathe/extrude/tube point blocks. */
export type PointStmt =
  | { kind: 'point'; coords: Expr[]; line: number; col: number }
  | { kind: 'let'; name: string; expr: Expr; type?: DslType; line: number; col?: number }
  /** B3D v5 `push listIdent expr`. */
  | { kind: 'push'; name: string; expr: Expr; line: number; col: number }
  | { kind: 'if'; cond: Expr; then: PointStmt[]; else?: PointStmt[]; line: number; col: number }
  | {
      kind: 'for'; name: string; start: Expr; end: Expr; step?: Expr; inclusive: boolean;
      body: PointStmt[]; line: number; col: number;
    };

/** A `{ ... }` point block with embedded let/if/for + `point` lines. */
export type PointBlock = PointStmt[];

/** B3D v3 verifier reference. */
export type VerifyRef =
  /** `at:x,y,z` literal world-space point. */
  | { kind: 'at'; x: Expr; y: Expr; z: Expr; line: number; col: number }
  /** named node / `node.anchor` / `node.a.b` chain resolved in scoped nodeRefs. */
  | { kind: 'node'; path: string[]; line: number; col: number }
  /** B3D v4 `scene` keyword: whole-scene reference (verify_connected / verify_no_duplicates / verify_symmetric). */
  | { kind: 'scene'; line: number; col: number }
  /** B3D v5 `ground(x, z)` world point `(x, 0, z)`. */
  | { kind: 'ground'; x: Expr; z: Expr; line: number; col: number };

/** B3D v3 verifier kinds. */
export type ContractKind =
  | 'assert' | 'verify_touch' | 'verify_seated' | 'verify_grounded' | 'verify_apart'
  // ---- B3D v4 coherence verifiers ----
  | 'verify_manifold'
  | 'verify_connected'
  | 'verify_mesh_apart'
  | 'verify_inside'
  | 'verify_symmetric'
  | 'verify_upright'
  | 'verify_no_duplicates'
  // ---- B3D v5.6e organic coherence verifiers ----
  | 'verify_single_component'
  | 'verify_no_self_intersect';

/** B3D v4 `link` alignment mode. */
export type LinkAlign = 'none' | 'opposite' | 'parallel';

export type Axis = 'x' | 'y' | 'z';
/**
 * B3D v1-v5 `push|pull|smooth|pinch` + B3D v5.5 Blender-style brushes
 * `draw|inflate|clay|crease|flatten|grab|snake_hook`. Superset; existing unchanged.
 */
export type SculptMode =
  | 'push' | 'pull' | 'smooth' | 'pinch'
  | 'draw' | 'inflate' | 'clay' | 'crease' | 'flatten' | 'grab' | 'snake_hook';
export type Falloff = 'smooth' | 'linear';
export type DeformType = 'taper' | 'twist' | 'bend';
/** B3D v5.5 smooth mode. */ export type SmoothMode = 'laplacian' | 'taubin';

export type PrimKind =
  | 'box' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'plane'
  | 'lathe' | 'profile' | 'extrude';

/** A single parameter in a `struct` definition. */
export interface StructParam {
  name: string;
  /** optional default expression (`param = expr`), evaluated with caller vars + earlier params in scope. */
  default?: Expr;
  /** B3D v5 optional type annotation `: int | : float | : vec3 | : list`. */
  type?: DslType;
  line: number;
  col: number;
}

/** A single argument at a `structCall` site. */
export type CallArg =
  | { kind: 'pos'; expr: Expr }
  /** named argument; canonical `name:expr`, forgiving alias `name=expr`. */
  | { kind: 'named'; name: string; expr: Expr; line: number; col: number };

export type Statement =
  | { kind: 'let'; name: string; expr: Expr; type?: DslType; line: number; col?: number }
  /** B3D v5 `push listIdent expr`; mutates the list variable in current scope. */
  | { kind: 'push'; name: string; expr: Expr; line: number; col: number }
  | { kind: 'mat'; name: string; params: Param[]; line: number; col?: number }
  | { kind: 'material'; name: string; line: number; col?: number }
  | { kind: 'group'; name?: string; body: Statement[]; line: number; col?: number }
  | { kind: 'primitive'; prim: PrimKind; params: Param[]; line: number; col?: number }
  | { kind: 'lathe'; params: Param[]; block: PointBlock; line: number; col?: number }
  | { kind: 'extrude'; params: Param[]; block: PointBlock; flat: boolean; line: number; col?: number }
  | { kind: 'at'; v: [Expr, Expr, Expr]; line: number; col?: number }
  | { kind: 'rot'; v: [Expr, Expr, Expr]; line: number; col?: number }
  | { kind: 'scale'; v: [Expr, Expr, Expr]; line: number; col?: number }
  | { kind: 'mirror'; axis: Axis; line: number; col?: number }
  | { kind: 'array'; count: Expr; offset: [Expr, Expr, Expr]; line: number; col?: number }
  | { kind: 'radial'; count: Expr; axis: Axis; line: number; col?: number }
  | { kind: 'subdivide'; level: Expr; line: number; col?: number }
  | { kind: 'sculpt'; params: Param[]; line: number; col?: number }
  /** B3D v5.5 `sculpt_curve` / `sculpt_stroke`: surface-conforming sculpt along a Catmull-Rom curve. */
  | ScultCurveStmt
  /** B3D v5.5 `remesh mode:isotropic|voxel ...`. */
  | RemeshStmt
  /** B3D v5.5 `dyntopo ...`. */
  | DyntopoStmt
  | { kind: 'displace'; params: Param[]; line: number; col?: number }
  | { kind: 'deform'; params: Param[]; line: number; col?: number }
  | { kind: 'smooth'; iterations: Expr; line: number; col?: number;
      /** B3D v5.5 `mode:laplacian|taubin`. */ mode?: SmoothMode;
      /** Taubin λ. */ lambda?: Expr; /** Taubin μ. */ mu?: Expr }
  /** `if cond { ... } else if ... else { ... }`. */
  | { kind: 'if'; cond: Expr; then: Statement[]; else?: Statement[]; line: number; col: number }
  /** `for ident in start..end [step expr] { ... }` / `..=`. */
  | {
      kind: 'for'; name: string; start: Expr; end: Expr; step?: Expr; inclusive: boolean;
      body: Statement[]; line: number; col: number;
    }
  /** `struct Name(params) { ... }` definition; emits no node. */
  | { kind: 'struct'; name: string; params: StructParam[]; body: Statement[]; line: number; col: number }
  /** `Name(args)` node-creating instantiation -> group node; optional `name:ident`. */
  | { kind: 'structCall'; name: string; args: CallArg[]; instanceName?: string; line: number; col: number }
  // ---- B3D v3 ----
  /** `fn name(params) = expr` / `fn name(params) { ... return expr }` pure definition; emits no node; hoisted. */
  | { kind: 'fn'; def: FnDef; line: number; col: number }
  /** `tube radius radiusEnd radialSegments tubularSegments closed ... { point x,y,z + let/if/for }`. */
  | { kind: 'tube'; params: Param[]; block: PointBlock; line: number; col?: number }
  /** `anchor <name> at:x,y,z [dir:x,y,z] [up:x,y,z]` invisible local-space reference; 0 triangles. */
  | { kind: 'anchor'; name: string; at: [Expr, Expr, Expr]; dir?: [Expr, Expr, Expr]; up?: [Expr, Expr, Expr]; line: number; col: number }
  /** `assert <expr>` non-destructive contract; 0 triangles. */
  | { kind: 'assert'; expr: Expr; line: number; col: number }
  /** `verify_touch <refA> <refB> [tol:expr]`. */
  | { kind: 'verify_touch'; a: VerifyRef; b: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_seated <topNode> <baseNode> [tol:expr]`. */
  | { kind: 'verify_seated'; top: VerifyRef; base: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_grounded <node> [tol:expr]`. */
  | { kind: 'verify_grounded'; node: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_apart <nodeA> <nodeB> [min:expr]`. */
  | { kind: 'verify_apart'; a: VerifyRef; b: VerifyRef; min: Expr; line: number; col: number }
  // ---- B3D v4 ----
  /** `verify_manifold <node>`. */
  | { kind: 'verify_manifold'; node: VerifyRef; line: number; col: number }
  /** `verify_connected <groupOrScene> [tol:expr]`. */
  | { kind: 'verify_connected'; node: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_mesh_apart <nodeA> <nodeB> [min:expr]`. */
  | { kind: 'verify_mesh_apart'; a: VerifyRef; b: VerifyRef; min: Expr; line: number; col: number }
  /** `verify_inside <innerNode> <outerNode> [margin:expr]`. */
  | { kind: 'verify_inside'; inner: VerifyRef; outer: VerifyRef; margin: Expr; line: number; col: number }
  /** `verify_symmetric <nodeOrGroup> axis:x|y|z [tol:expr]`. */
  | { kind: 'verify_symmetric'; node: VerifyRef; axis: Axis; tol: Expr; line: number; col: number }
  /** `verify_upright <node> [maxTilt:expr]`. */
  | { kind: 'verify_upright'; node: VerifyRef; maxTilt: Expr; line: number; col: number }
  /** `verify_no_duplicates <groupOrScene> [tol:expr]`. */
  | { kind: 'verify_no_duplicates'; node: VerifyRef; tol: Expr; line: number; col: number }
  /** B3D v5.6e `verify_single_component <node>`. */
  | { kind: 'verify_single_component'; node: VerifyRef; line: number; col: number }
  /** B3D v5.6e `verify_no_self_intersect <node>`. */
  | { kind: 'verify_no_self_intersect'; node: VerifyRef; line: number; col: number }
  /** `link <sourceRef> to <targetRef> [align:none|opposite|parallel]`. */
  | { kind: 'link'; source: VerifyRef; target: VerifyRef; align: LinkAlign; line: number; col: number }
  /** `link_span <barNode> from <refA> to <refB> [axis:x|y|z]`. */
  | { kind: 'link_span'; bar: VerifyRef; a: VerifyRef; b: VerifyRef; axis: Axis; line: number; col: number }
  // ---- B3D v5 ----
  /** `create mesh|surface|loft ... { ... }`. */
  | CreateStmt
  /** `arch_span ... from <refA> to <refB>`. */
  | ArchSpanStmt;

/** B3D v5 `create` form + B3D v5.5 `sdf`. */
export type CreateForm = 'mesh' | 'surface' | 'loft' | 'sdf';

/** B3D v5 statement inside a `create { ... }` block. */
export type CreateStmtInner =
  | { kind: 'let'; name: string; expr: Expr; type?: DslType; line: number; col?: number }
  | { kind: 'if'; cond: Expr; then: CreateStmtInner[]; else?: CreateStmtInner[]; line: number; col: number }
  | { kind: 'for'; name: string; start: Expr; end: Expr; step?: Expr; inclusive: boolean; body: CreateStmtInner[]; line: number; col: number }
  | { kind: 'push'; name: string; expr: Expr; line: number; col: number }
  /** `vert(x,y,z)` / `vert(vec3)` -> 0-based int vertex index. */
  | { kind: 'vert'; coords: Expr[]; line: number; col: number }
  /** `tri i0, i1, i2`. */
  | { kind: 'tri'; i0: Expr; i1: Expr; i2: Expr; line: number; col: number }
  /** `quad i0, i1, i2, i3`. */
  | { kind: 'quad'; i0: Expr; i1: Expr; i2: Expr; i3: Expr; line: number; col: number }
  /** `point vec3Expr` alias for surface return. */
  | { kind: 'point'; coords: Expr[]; line: number; col: number }
  /** `return vec3Expr`. */
  | { kind: 'return'; expr: Expr; line: number; col: number }
  /** `ring listOfVec3Expr`. */
  | { kind: 'ring'; ring: Expr; line: number; col: number };

export type CreateStmtInnerBlock = CreateStmtInner[];

export type CreateShape = 'semicircle' | 'catenary' | 'parabola';

export interface CreateStmt {
  kind: 'create';
  form: CreateForm;
  /** `uSegs` (surface). */
  uSegs?: Expr;
  /** `vSegs` (surface). */
  vSegs?: Expr;
  uClosed?: boolean;
  vClosed?: boolean;
  capStart?: boolean;
  capEnd?: boolean;
  params: Param[];
  block: CreateStmtInnerBlock;
  /** B3D v5.5 `create sdf` block. */
  sdfBlock?: SdfStmt[];
  line: number;
  col: number;
}

/** B3D v5 `arch_span`. */
export interface ArchSpanStmt {
  kind: 'arch_span';
  shape: CreateShape;
  rise?: Expr;
  radius: Expr;
  segments: number;
  radialSegments: number;
  up?: [Expr, Expr, Expr];
  pin: 'ground' | 'structure';
  from: VerifyRef;
  to: VerifyRef;
  params: Param[];
  line: number;
  col: number;
}

// ===================== B3D v5.5 =====================

/** B3D v5.5 `sculpt_curve` / `sculpt_stroke`. */
export interface ScultCurveStmt {
  kind: 'sculpt_curve';
  params: Param[];
  line: number;
  col: number;
}

/** B3D v5.5 `remesh`. */
export interface RemeshStmt {
  kind: 'remesh';
  params: Param[];
  line: number;
  col: number;
}

/** B3D v5.5 `dyntopo`. */
export interface DyntopoStmt {
  kind: 'dyntopo';
  params: Param[];
  /** `dyntopo flood`. */
  flood?: boolean;
  line: number;
  col: number;
}

/** B3D v5.5 SDF primitive kinds. */
export type SdfPrimKind =
  | 'sd_sphere' | 'sd_ellipsoid' | 'sd_box' | 'sd_capsule' | 'sd_torus'
  | 'sd_cone' | 'sd_plane' | 'sd_chain' | 'sd_mesh'
  | 'sd_curve';

/** B3D v5.5 SDF blend. */
export type SdfBlend = 'union' | 'subtract' | 'intersect';

/** B3D v5.5 immutable SDF statement. */
export type SdfStmt =
  | { kind: 'let'; name: string; expr: Expr; type?: DslType; line: number; col?: number }
  | { kind: 'if'; cond: Expr; then: SdfStmt[]; else?: SdfStmt[]; line: number; col: number }
  | { kind: 'for'; name: string; start: Expr; end: Expr; step?: Expr; inclusive: boolean; body: SdfStmt[]; line: number; col: number }
  | { kind: 'push'; name: string; expr: Expr; line: number; col: number }
  | { kind: 'prim'; prim: SdfPrimKind; params: Param[]; nodeRef?: VerifyRef; line: number; col: number }
  | { kind: 'union'; smooth?: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'subtract'; smooth?: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'intersect'; smooth?: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'displace'; strength: Expr; scale: Expr; seed: Expr; children: SdfStmt[]; line: number; col: number }
  // ---- B3D v5.6e combinators (NOT top-level KEYWORDS) ----
  | { kind: 'mirror'; axis: Axis; smooth?: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'shell'; thickness: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'round'; radius: Expr; children: SdfStmt[]; line: number; col: number }
  | { kind: 'offset'; amount: Expr; children: SdfStmt[]; line: number; col: number };

/** B3D v5.5 `dyntopo` settings on a `MeshNode`. */
export interface DyntopoState {
  enable: boolean;
  method: 'subdivide' | 'collapse' | 'subdivide_collapse';
  mode: 'constant' | 'brush';
  detail: number;
  resolution?: number;
}
