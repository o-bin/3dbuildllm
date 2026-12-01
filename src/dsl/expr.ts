import type { BinOp, Expr, FnDef, FnStmt, NodeProp, StructParam } from './ast';
import { DslError } from './errors';
import { hash as noiseHash, noise1, noise3 as noise3d } from '../geometry/noise';

/** Numeric constants available in expressions. */
export const CONSTS: Readonly<Record<string, number>> = {
  pi: Math.PI,
  tau: Math.PI * 2,
  e: Math.E,
  true: 1,
  false: 0,
};

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

/** A builtin math function. `minArity`/`maxArity` (Infinity) bounds. */
interface Builtin { minArity: number; maxArity: number; fn: (args: number[], line: number) => number; }

function need(cond: boolean, msg: string, line: number): void {
  if (!cond) throw new DslError(msg, line, 1, 'semantic');
}

function smoothstep01(t: number): number { const c = t < 0 ? 0 : t > 1 ? 1 : t; return c * c * (3 - 2 * c); }

// ---- B3D v4 helpers ----
/** shortest-path angular difference in degrees -> [-180,180). */
export function wrapDeg(deg: number): number {
  const m = ((deg + 180) % 360 + 360) % 360;
  return m - 180;
}
export function mixAngle(a: number, b: number, t: number): number {
  return wrapDeg(a + wrapDeg(b - a) * t);
}
/** B3D v4 `yawTo(dx,dz)`: degrees; `rot 0,yaw,pitch` + `pitchTo` maps local +X onto normalize(dx,dy,dz). */
export function yawToDeg(dx: number, dz: number): number {
  return Math.atan2(-dz, dx) * RAD;
}
/** B3D v4 `pitchTo(dx,dy,dz)`: degrees; Three.js `XYZ` `rot 0,yaw,pitch`. */
export function pitchToDeg(dx: number, dy: number, dz: number): number {
  return Math.atan2(dy, Math.hypot(dx, dz)) * RAD;
}
const fractN = (x: number): number => x - Math.floor(x);

/**
 * Closed allowlist of builtin math functions (no `eval`, no `Function`, no user-defined
 * expression functions shadowing these). All trigonometry is in DEGREES, consistent with `rot`,
 * `deform bend`, `radial`, `lathe arc`, `torus arc`. B3D v3 user `fn`s can never collide with
 * these names.
 */
export const BUILTINS: Readonly<Record<string, Builtin>> = {
  // trig (degrees)
  sin: { minArity: 1, maxArity: 1, fn: (a) => Math.sin(a[0]! * DEG) },
  cos: { minArity: 1, maxArity: 1, fn: (a) => Math.cos(a[0]! * DEG) },
  tan: { minArity: 1, maxArity: 1, fn: (a) => Math.tan(a[0]! * DEG) },
  asin: {
    minArity: 1, maxArity: 1,
    fn: (a, line) => { need(a[0]! >= -1 && a[0]! <= 1, `asin domain [-1,1], got ${a[0]}`, line); return Math.asin(a[0]!) * RAD; },
  },
  acos: {
    minArity: 1, maxArity: 1,
    fn: (a, line) => { need(a[0]! >= -1 && a[0]! <= 1, `acos domain [-1,1], got ${a[0]}`, line); return Math.acos(a[0]!) * RAD; },
  },
  atan2: { minArity: 2, maxArity: 2, fn: (a) => Math.atan2(a[0]!, a[1]!) * RAD }, // atan2(y, x)
  // misc
  sqrt: { minArity: 1, maxArity: 1, fn: (a, line) => { need(a[0]! >= 0, `sqrt of negative ${a[0]}`, line); return Math.sqrt(a[0]!); } },
  abs: { minArity: 1, maxArity: 1, fn: (a) => Math.abs(a[0]!) },
  pow: { minArity: 2, maxArity: 2, fn: (a) => Math.pow(a[0]!, a[1]!) },
  min: { minArity: 1, maxArity: Infinity, fn: (a) => Math.min(...a) },
  max: { minArity: 1, maxArity: Infinity, fn: (a) => Math.max(...a) },
  clamp: {
    minArity: 3, maxArity: 3,
    fn: (a, line) => {
      const [x, lo, hi] = [a[0]!, a[1]!, a[2]!];
      need(lo <= hi, `clamp lo (${lo}) > hi (${hi})`, line);
      return Math.max(lo, Math.min(hi, x));
    },
  },
  floor: { minArity: 1, maxArity: 1, fn: (a) => Math.floor(a[0]!) },
  ceil: { minArity: 1, maxArity: 1, fn: (a) => Math.ceil(a[0]!) },
  round: { minArity: 1, maxArity: 1, fn: (a) => Math.round(a[0]!) },
  lerp: { minArity: 3, maxArity: 3, fn: (a) => a[0]! + (a[1]! - a[0]!) * a[2]! },
  smoothstep: {
    minArity: 3, maxArity: 3,
    fn: (a, line) => {
      const [e0, e1, x] = [a[0]!, a[1]!, a[2]!];
      need(e1 !== e0, `smoothstep e0 == e1 (${e0})`, line);
      return smoothstep01((x - e0) / (e1 - e0));
    },
  },
  rad: { minArity: 1, maxArity: 1, fn: (a) => a[0]! * DEG },
  deg: { minArity: 1, maxArity: 1, fn: (a) => a[0]! * RAD },

  // ===================== B3D v4: extended parametric math (closed allowlist, pure, deterministic) =====================

  // ---- parametric curves (scalar; apply per-component for vectors) ----
  bezier2: { minArity: 4, maxArity: 4, fn: (a) => { const [p0, p1, p2, t] = [a[0]!, a[1]!, a[2]!, a[3]!]; const u = 1 - t; return u * u * p0 + 2 * u * t * p1 + t * t * p2; } },
  bezier3: { minArity: 5, maxArity: 5, fn: (a) => { const [p0, p1, p2, p3, t] = [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!]; const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; } },
  hermite: {
    minArity: 5, maxArity: 5,
    fn: (a) => {
      const [p0, m0, p1, m1, t] = [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!];
      const t2 = t * t; const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1; const h10 = t3 - 2 * t2 + t; const h01 = -2 * t3 + 3 * t2; const h11 = t3 - t2;
      return h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
    },
  },
  catmull: {
    minArity: 5, maxArity: 5,
    fn: (a) => {
      const [p0, p1, p2, p3, t] = [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!];
      const t2 = t * t; const t3 = t2 * t;
      return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
    },
  },

  // ---- hyperbolic & exp / log ----
  sinh: { minArity: 1, maxArity: 1, fn: (a) => Math.sinh(a[0]!) },
  cosh: { minArity: 1, maxArity: 1, fn: (a) => Math.cosh(a[0]!) },
  tanh: { minArity: 1, maxArity: 1, fn: (a) => Math.tanh(a[0]!) },
  exp: { minArity: 1, maxArity: 1, fn: (a) => Math.exp(a[0]!) },
  ln: { minArity: 1, maxArity: 1, fn: (a, line) => { need(a[0]! > 0, `ln domain x>0, got ${a[0]}`, line); return Math.log(a[0]!); } },
  log10: { minArity: 1, maxArity: 1, fn: (a, line) => { need(a[0]! > 0, `log10 domain x>0, got ${a[0]}`, line); return Math.log10(a[0]!); } },
  sign: { minArity: 1, maxArity: 1, fn: (a) => Math.sign(a[0]!) },
  fract: { minArity: 1, maxArity: 1, fn: (a) => fractN(a[0]!) },

  // ---- vector / orientation scalars ----
  hypot2: { minArity: 2, maxArity: 2, fn: (a) => Math.hypot(a[0]!, a[1]!) },
  hypot3: { minArity: 3, maxArity: 3, fn: (a) => Math.hypot(a[0]!, a[1]!, a[2]!) },
  dist2: { minArity: 4, maxArity: 4, fn: (a) => Math.hypot(a[2]! - a[0]!, a[3]! - a[1]!) },
  dist3: { minArity: 6, maxArity: 6, fn: (a) => Math.hypot(a[3]! - a[0]!, a[4]! - a[1]!, a[5]! - a[2]!) },
  dot2: { minArity: 4, maxArity: 4, fn: (a) => a[0]! * a[2]! + a[1]! * a[3]! },
  dot3: { minArity: 6, maxArity: 6, fn: (a) => a[0]! * a[3]! + a[1]! * a[4]! + a[2]! * a[5]! },
  // B3D v4: degrees matching Three.js `XYZ` `rot 0, yaw, pitch`. +X forward combined identity.
  yawTo: { minArity: 2, maxArity: 2, fn: (a) => yawToDeg(a[0]!, a[1]!) },
  pitchTo: { minArity: 3, maxArity: 3, fn: (a) => pitchToDeg(a[0]!, a[1]!, a[2]!) },
  mixAngle: { minArity: 3, maxArity: 3, fn: (a) => mixAngle(a[0]!, a[1]!, a[2]!) },
  wrapDeg: { minArity: 1, maxArity: 1, fn: (a) => wrapDeg(a[0]!) },

  // ---- easing & periodic waves ----
  easeIn: { minArity: 1, maxArity: 1, fn: (a) => { const t = a[0]!; return t * t; } },
  easeOut: { minArity: 1, maxArity: 1, fn: (a) => { const t = a[0]!; return 1 - (1 - t) * (1 - t); } },
  easeInOut: { minArity: 1, maxArity: 1, fn: (a) => { const t = a[0]!; return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) * (-2 * t + 2)) / 2; } },
  remap: {
    minArity: 5, maxArity: 5,
    fn: (a, line) => {
      const [x, in0, in1, out0, out1] = [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!];
      need(in0 !== in1, `remap in0 == in1 (${in0})`, line);
      return (x - in0) / (in1 - in0) * (out1 - out0) + out0;
    },
  },
  tri: { minArity: 1, maxArity: 1, fn: (a) => 2 * Math.abs(fractN(a[0]! + 0.5) - 0.5) },
  pingpong: {
    minArity: 2, maxArity: 2,
    fn: (a, line) => {
      const [t, len] = [a[0]!, a[1]!];
      need(len > 0, `pingpong len must be > 0, got ${len}`, line);
      return len - Math.abs(fractN(t / (2 * len)) * 2 * len - len);
    },
  },
  step: { minArity: 2, maxArity: 2, fn: (a) => (a[1]! >= a[0]! ? 1 : 0) }, // step(edge, x)
  pulse: { minArity: 3, maxArity: 3, fn: (a) => (a[2]! >= a[0]! && a[2]! <= a[1]! ? 1 : 0) }, // pulse(a, b, x)

  // ---- deterministic hash / noise (reuse integer hash; NO Math.random) ----
  hash: { minArity: 2, maxArity: 2, fn: (a) => noiseHash(a[0]!, a[1]!) }, // hash(seed, idx) -> [0,1)
  noise1: { minArity: 1, maxArity: 1, fn: (a) => noise1(a[0]!) },         // noise1(x) -> [-1,1]
  noise3: { minArity: 3, maxArity: 3, fn: (a) => noise3d(a[0]!, a[1]!, a[2]!) }, // noise3(x,y,z) -> [-1,1]
};

/** Set of builtin names (used by the parser for call resolution + reserved call-position names). */
export const BUILTIN_NAMES: ReadonlySet<string> = new Set(Object.keys(BUILTINS));

// ---------------- B3D v3: pure user functions (`fn`) ----------------

/** Max nesting depth of `fn` calls (direct + mutual recursion). */
export const MAX_FN_DEPTH = 32;

/**
 * Evaluation environment threaded through `evalExpr`. Backward compatible: existing
 * `evalExpr(e, vars)` calls pass no `env`.
 *
 * STRICT PURITY: a user `fn` body sees ONLY its params + own `let`s + `moduleLets`
 * (pure module-level `let` constants) + `CONSTS` + `BUILTINS` + other `fn`s.
 * It NEVER sees caller-local scope, is side-effect-free on the scene, mutates nothing,
 * and cannot call `struct`s. (Call-site argument expressions are evaluated in caller scope.)
 */
/** B3D v4 resolver for `node.prop` inside Phase-3 `assert`. */
export type NodePropResolver = (node: unknown, prop: NodeProp) => number;

export interface FnEnv {
  /** hoisted user `fn` definitions. */
  fns?: ReadonlyMap<string, FnDef>;
  /** pure module-level `let` constants visible to `fn` bodies + defaults (root scope vars). */
  moduleLets?: ReadonlyMap<string, number>;
  /** B3D v4 `node.prop` resolver; provided only in Phase-3 contract evaluation. */
  resolveNodeProp?: NodePropResolver;
}

const EMPTY_MAP: ReadonlyMap<string, number> = new Map();

/** Signal for `return expr`. */
class FnReturn { constructor(public readonly value: number) {} }

/**
 * Evaluate a numeric expression safely. No `eval`, no `Function`. Returns number;
 * comparisons/logic -> 1/0. `env` (optional) supplies user `fn`s + module-level lets.
 */
export function evalExpr(e: Expr, vars: ReadonlyMap<string, number>, env?: FnEnv, depth = 0): number {
  switch (e.kind) {
    case 'num':
      return e.value;
    case 'var': {
      const own = vars.get(e.name);
      if (own !== undefined) return own;
      const c = CONSTS[e.name];
      if (c !== undefined) return c;
      throw new DslError(`unknown variable '${e.name}'`, e.line, e.col ?? 1, 'semantic');
    }
    case 'unary': {
      if (e.op === '!') return evalExpr(e.arg, vars, env, depth) !== 0 ? 0 : 1;
      const v = evalExpr(e.arg, vars, env, depth);
      return e.op === '-' ? -v : v;
    }
    case 'bin': {
      // short-circuit boolean logic
      if (e.op === '&&') return evalExpr(e.left, vars, env, depth) !== 0 && evalExpr(e.right, vars, env, depth) !== 0 ? 1 : 0;
      if (e.op === '||') return evalExpr(e.left, vars, env, depth) !== 0 || evalExpr(e.right, vars, env, depth) !== 0 ? 1 : 0;

      const l = evalExpr(e.left, vars, env, depth);
      const r = evalExpr(e.right, vars, env, depth);
      return applyBin(e.op, l, r);
    }
    case 'call': {
      const b = BUILTINS[e.name];
      if (b) {
        if (e.args.length < b.minArity || e.args.length > b.maxArity) {
          const want = b.maxArity === Infinity
            ? `${b.minArity}+`
            : b.minArity === b.maxArity ? `${b.minArity}` : `${b.minArity}..${b.maxArity}`;
          throw new DslError(`'${e.name}' expects ${want} args, got ${e.args.length}`, e.line, e.col ?? 1, 'semantic');
        }
        // evaluate args in caller scope
        const args = e.args.map((a) => evalExpr(a, vars, env, depth));
        return b.fn(args, e.line);
      }
      const def = env?.fns?.get(e.name);
      if (def) return callFn(def, e.args, vars, env ?? {}, e.line, e.col ?? 1, depth);
      throw new DslError(`unknown function '${e.name}'`, e.line, e.col ?? 1, 'semantic');
    }
    case 'nodeProp': {
      // B3D v4: read-only world-space node geometry; ONLY valid in Phase-3 `assert`.
      const target = e.node;
      if (target === undefined || target === null) {
        throw new DslError(
          `node geometry property '${e.prop}' is only available inside a Phase-3 \`assert\` (evaluated after assembly); not allowed in Phase-1 let / for / primitive params / fn`,
          e.line, e.col ?? 1, 'semantic',
        );
      }
      const resolver = env?.resolveNodeProp;
      if (!resolver) {
        throw new DslError(`node geometry property '${e.prop}' requires a Phase-3 scene context`, e.line, e.col ?? 1, 'semantic');
      }
      return resolver(target, e.prop);
    }
  }
}

// ---------------- `fn` invocation (pure; recursion-guarded) ----------------

function callFn(
  def: FnDef,
  argExprs: Expr[],
  callerVars: ReadonlyMap<string, number>,
  env: FnEnv,
  line: number,
  col: number,
  depth: number,
): number {
  const name = def.name;
  if (depth >= MAX_FN_DEPTH) {
    throw new DslError(`fn recursion depth exceeded MAX_FN_DEPTH=${MAX_FN_DEPTH} calling '${name}'`, line, col, 'semantic');
  }
  const params: StructParam[] = def.params;
  if (argExprs.length > params.length) {
    throw new DslError(`fn '${name}' expects at most ${params.length} args, got ${argExprs.length}`, line, col, 'semantic');
  }
  const moduleLets = env.moduleLets ?? EMPTY_MAP;
  // evaluate explicit args in CALLER scope (caller-locals allowed here only)
  const explicit: number[] = argExprs.map((a) => {
    const v = evalExpr(a, callerVars, env, depth);
    if (!Number.isFinite(v)) throw new DslError(`non-finite argument to fn '${name}'`, line, col, 'semantic');
    return v;
  });

  // STRICT PURITY: body scope = module-level lets + params + own lets (NOT caller scope)
  const scope = new Map<string, number>(moduleLets);
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    let value: number;
    if (i < explicit.length) {
      value = explicit[i]!;
    } else if (p.default !== undefined) {
      // defaults: left->right; see module-level lets + earlier bound params
      value = evalExpr(p.default, scope, env, depth + 1);
      if (!Number.isFinite(value)) throw new DslError(`non-finite default for param '${p.name}' of fn '${name}'`, p.line, p.col, 'semantic');
    } else {
      throw new DslError(`fn '${name}' missing required argument '${p.name}'`, line, col, 'semantic');
    }
    scope.set(p.name, value);
  }

  let result: number;
  try {
    runFnBlock(def.body, scope, env, depth + 1);
    // fell off end without return
    throw new DslError(`fn '${name}' fell off the end without 'return expr'`, def.line, def.col, 'semantic');
  } catch (sig) {
    if (sig instanceof FnReturn) result = sig.value;
    else throw sig;
  }
  // evalFinite on return value
  if (!Number.isFinite(result)) throw new DslError(`fn '${name}' returned non-finite number`, line, col, 'semantic');
  return result;
}

function runFnBlock(stmts: FnStmt[], scope: Map<string, number>, env: FnEnv, depth: number): void {
  for (const s of stmts) runFnStmt(s, scope, env, depth);
}

function runFnStmt(s: FnStmt, scope: Map<string, number>, env: FnEnv, depth: number): void {
  switch (s.kind) {
    case 'let': {
      const v = evalExpr(s.expr, scope, env, depth);
      if (!Number.isFinite(v)) throw new DslError(`non-finite value for 'let ${s.name}'`, s.line, s.col ?? 1, 'semantic');
      scope.set(s.name, v);
      return;
    }
    case 'if': {
      if (evalExpr(s.cond, scope, env, depth) !== 0) runFnBlock(s.then, scope, env, depth);
      else if (s.else) runFnBlock(s.else, scope, env, depth);
      return;
    }
    case 'for': {
      const start = evalExpr(s.start, scope, env, depth);
      const end = evalExpr(s.end, scope, env, depth);
      const step = s.step ? evalExpr(s.step, scope, env, depth) : 1;
      const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
      // `for` body runs in `scope`; only the LOOP VAR is saved/restored. `let` inside the
      // body updates the enclosing binding so pure accumulation (`let s=0 ... let s=s+i`) works.
      const had = scope.has(s.name); const saved = scope.get(s.name);
      try {
        for (const v of values) { scope.set(s.name, v); runFnBlock(s.body, scope, env, depth); }
      } finally {
        if (had) scope.set(s.name, saved!); else scope.delete(s.name);
      }
      return;
    }
    case 'return': {
      const v = evalExpr(s.expr, scope, env, depth);
      throw new FnReturn(v);
    }
  }
}

// ---------------- shared bounded range (scene `for` + `fn` `for`) ----------------

/** Boundary tolerance for float `for` range endpoints. */
export const RANGE_EPS = 1e-9;
/** Max iterations per `for` loop. */
export const MAX_LOOP_ITERS = 256;

export function boundedRange(start: number, end: number, step: number, inclusive: boolean, line: number, col: number): number[] {
  const out: number[] = [];
  if (step === 0) throw new DslError(`for step must not be 0`, line, col, 'semantic');
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) throw new DslError(`for range must be finite`, line, col, 'semantic');
  const ascending = step > 0;
  // k bound + per-iteration cap; throw before any body execution / allocation
  for (let k = 0; k <= MAX_LOOP_ITERS + 1; k++) {
    const v = start + k * step;
    const within = ascending
      ? (inclusive ? v <= end + RANGE_EPS : v < end && Math.abs(v - end) > RANGE_EPS)
      : (inclusive ? v >= end - RANGE_EPS : v > end && Math.abs(v - end) > RANGE_EPS);
    if (!within) break;
    out.push(v);
    if (out.length > MAX_LOOP_ITERS) {
      throw new DslError(`for loop exceeds MAX_LOOP_ITERS=${MAX_LOOP_ITERS}`, line, col, 'semantic');
    }
  }
  return out;
}

// ---------------- binop + finite ----------------

function applyBin(op: BinOp, l: number, r: number): number {
  switch (op) {
    case '+': return l + r;
    case '-': return l - r;
    case '*': return l * r;
    case '/':
      if (r === 0) throw new DslError('division by zero', 0, 1, 'semantic');
      return l / r;
    case '%':
      if (r === 0) throw new DslError('modulo by zero', 0, 1, 'semantic');
      return l % r;
    case '==': return l === r ? 1 : 0;
    case '!=': return l !== r ? 1 : 0;
    case '<': return l < r ? 1 : 0;
    case '<=': return l <= r ? 1 : 0;
    case '>': return l > r ? 1 : 0;
    case '>=': return l >= r ? 1 : 0;
    case '&&': return l !== 0 && r !== 0 ? 1 : 0; // unreachable (short-circuited) but kept total
    case '||': return l !== 0 || r !== 0 ? 1 : 0; // unreachable (short-circuited) but kept total
  }
}

/** Evaluate and require a finite number. */
export function evalFinite(e: Expr, vars: ReadonlyMap<string, number>, line: number, env?: FnEnv): number {
  const v = evalExpr(e, vars, env);
  if (!Number.isFinite(v)) throw new DslError(`non-finite number`, line, 1, 'semantic');
  return v;
}

/** Truthiness for `if` / conditions. */
export function truthy(v: number): boolean { return v !== 0; }
