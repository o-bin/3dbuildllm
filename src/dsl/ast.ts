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

export type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'var'; name: string; line: number; col?: number }
  | { kind: 'unary'; op: UnaryOp; arg: Expr }
  | { kind: 'bin'; op: BinOp; left: Expr; right: Expr }
  /** Built-in math call (closed allowlist; resolved in expr.ts, never struct calls). */
  | { kind: 'call'; name: string; args: Expr[]; line: number; col?: number }
  /** B3D v4 `node.prop` read-only world-space geometry (only valid in Phase-3 `assert`). */
  | NodePropRef;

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
  | { kind: 'let'; name: string; expr: Expr; line: number; col?: number }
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
  line: number;
  col: number;
}

/** B3D v3 point-collector statement inside lathe/extrude/tube point blocks. */
export type PointStmt =
  | { kind: 'point'; coords: Expr[]; line: number; col: number }
  | { kind: 'let'; name: string; expr: Expr; line: number; col?: number }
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
  | { kind: 'scene'; line: number; col: number };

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
  | 'verify_no_duplicates';

/** B3D v4 `link` alignment mode. */
export type LinkAlign = 'none' | 'opposite' | 'parallel';

export type Axis = 'x' | 'y' | 'z';
export type SculptMode = 'push' | 'pull' | 'smooth' | 'pinch';
export type Falloff = 'smooth' | 'linear';
export type DeformType = 'taper' | 'twist' | 'bend';

export type PrimKind =
  | 'box' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'plane'
  | 'lathe' | 'profile' | 'extrude';

/** A single parameter in a `struct` definition. */
export interface StructParam {
  name: string;
  /** optional default expression (`param = expr`), evaluated with caller vars + earlier params in scope. */
  default?: Expr;
  line: number;
  col: number;
}

/** A single argument at a `structCall` site. */
export type CallArg =
  | { kind: 'pos'; expr: Expr }
  /** named argument; canonical `name:expr`, forgiving alias `name=expr`. */
  | { kind: 'named'; name: string; expr: Expr; line: number; col: number };

export type Statement =
  | { kind: 'let'; name: string; expr: Expr; line: number; col?: number }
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
  | { kind: 'displace'; params: Param[]; line: number; col?: number }
  | { kind: 'deform'; params: Param[]; line: number; col?: number }
  | { kind: 'smooth'; iterations: Expr; line: number; col?: number }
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
  /** `link <sourceRef> to <targetRef> [align:none|opposite|parallel]`. */
  | { kind: 'link'; source: VerifyRef; target: VerifyRef; align: LinkAlign; line: number; col: number }
  /** `link_span <barNode> from <refA> to <refB> [axis:x|y|z]`. */
  | { kind: 'link_span'; bar: VerifyRef; a: VerifyRef; b: VerifyRef; axis: Axis; line: number; col: number };
