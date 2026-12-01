import type { BinOp, Expr, FnDef, FnStmt, StructParam } from './ast';
import { DslError } from './errors';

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
export interface FnEnv {
  /** hoisted user `fn` definitions. */
  fns?: ReadonlyMap<string, FnDef>;
  /** pure module-level `let` constants visible to `fn` bodies + defaults (root scope vars). */
  moduleLets?: ReadonlyMap<string, number>;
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
