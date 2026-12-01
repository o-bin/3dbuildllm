/** B3D abstract syntax tree. */

/** Binary operators in expressions. v1 `+ - * /` plus v2 `%`, comparisons, logic. */
export type BinOp =
  | '+' | '-' | '*' | '/' | '%'
  | '==' | '!=' | '<' | '<=' | '>' | '>='
  | '&&' | '||';

/** Unary operators. v1 `-`/`+`, v2 adds `!`. */
export type UnaryOp = '-' | '+' | '!';

export type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'var'; name: string; line: number; col?: number }
  | { kind: 'unary'; op: UnaryOp; arg: Expr }
  | { kind: 'bin'; op: BinOp; left: Expr; right: Expr }
  /** Built-in math call (closed allowlist; resolved in expr.ts, never struct calls). */
  | { kind: 'call'; name: string; args: Expr[]; line: number; col?: number };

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
  | { kind: 'node'; path: string[]; line: number; col: number };

/** B3D v3 verifier kinds. */
export type ContractKind = 'assert' | 'verify_touch' | 'verify_seated' | 'verify_grounded' | 'verify_apart';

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
  /** `anchor <name> at:x,y,z` invisible local-space reference point on current node; 0 triangles. */
  | { kind: 'anchor'; name: string; at: [Expr, Expr, Expr]; line: number; col: number }
  /** `assert <expr>` non-destructive contract; 0 triangles. */
  | { kind: 'assert'; expr: Expr; line: number; col: number }
  /** `verify_touch <refA> <refB> [tol:expr]`. */
  | { kind: 'verify_touch'; a: VerifyRef; b: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_seated <topNode> <baseNode> [tol:expr]`. */
  | { kind: 'verify_seated'; top: VerifyRef; base: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_grounded <node> [tol:expr]`. */
  | { kind: 'verify_grounded'; node: VerifyRef; tol: Expr; line: number; col: number }
  /** `verify_apart <nodeA> <nodeB> [min:expr]`. */
  | { kind: 'verify_apart'; a: VerifyRef; b: VerifyRef; min: Expr; line: number; col: number };
