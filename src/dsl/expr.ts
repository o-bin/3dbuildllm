import type { BinOp, DslType, Expr, FnDef, FnStmt, NodeProp, StructParam, UnaryOp } from './ast';
import * as THREE from 'three';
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

// ===================== B3D v5: first-class DslValue =====================

/** A builtin math function. `minArity`/`maxArity` (Infinity) bounds. */
interface Builtin { minArity: number; maxArity: number; fn: (args: number[], line: number) => number; }

/** B3D v5 maximum length of a list value. */
export const MAX_LIST_LEN = 10_000;

/**
 * B3D v5 discriminated-union runtime value. `int`/`float` are both finite JS numbers;
 * `int` requires `Number.isInteger`. `vec3` is a triple of finite numbers. `list` is
 * an ordered array of `DslValue`. There is NO string/boolean variant and NO `any`.
 */
export type DslValue =
  | { readonly kind: 'int'; readonly value: number }
  | { readonly kind: 'float'; readonly value: number }
  | { readonly kind: 'vec3'; readonly value: readonly [number, number, number] }
  | { readonly kind: 'list'; readonly value: DslValue[] };

export const DSL_TYPES: ReadonlySet<DslType> = new Set<DslType>(['int', 'float', 'vec3', 'list']);

// ---- constructors ----
export function toDsl(v: unknown, line = 0): DslValue {
  if (v === undefined || v === null) throw new DslError(`unknown value`, line, 1, 'semantic');
  if (typeof v === 'number') return num(v);
  if (isDslValue(v)) return v;
  throw new DslError(`unsupported value in scope`, line, 1, 'semantic');
}
export function isDslValue(v: unknown): v is DslValue {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'object' || v === null) return false;
  const o = v as { kind?: unknown; value?: unknown };
  if (o.kind === 'int' || o.kind === 'float') return typeof o.value === 'number' && Number.isFinite(o.value);
  if (o.kind === 'vec3') return Array.isArray(o.value) && o.value.length === 3 && (o.value as unknown[]).every((x) => typeof x === 'number' && Number.isFinite(x));
  if (o.kind === 'list') return Array.isArray(o.value);
  return false;
}
export function num(v: number): DslValue {
  if (!Number.isFinite(v)) throw new DslError(`non-finite number`, 0, 1, 'semantic');
  return Number.isInteger(v) ? { kind: 'int', value: v } : { kind: 'float', value: v };
}
export function vec3v(x: number, y: number, z: number): DslValue {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new DslError(`vec3 has non-finite component`, 0, 1, 'semantic');
  return { kind: 'vec3', value: [x, y, z] };
}
export function listv(items: DslValue[]): DslValue { return { kind: 'list', value: items }; }
export const EMPTY_LIST: DslValue = { kind: 'list', value: [] };

/** deep clone (lists cloned; fn purity + clone-on-bind). */
export function cloneValue(v: DslValue): DslValue {
  switch (v.kind) {
    case 'int': case 'float': return v;
    case 'vec3': return { kind: 'vec3', value: [v.value[0], v.value[1], v.value[2]] };
    case 'list': return { kind: 'list', value: v.value.map(cloneValue) };
  }
}

// ---- narrowing (no `any`) ----
export function asNumber(v: DslValue, what = 'value', line = 0): number {
  if (v.kind === 'int' || v.kind === 'float') return v.value;
  throw new DslError(`expected number but got ${v.kind} for ${what}`, line, 1, 'semantic');
}
export function asInt(v: DslValue, what = 'value', line = 0): number {
  const n = asNumber(v, what, line);
  if (!Number.isInteger(n)) throw new DslError(`${what} must be integer, got ${n}`, line, 1, 'semantic');
  return n;
}
export function asVec3(v: DslValue, what = 'value', line = 0): readonly [number, number, number] {
  if (v.kind === 'vec3') return v.value;
  throw new DslError(`expected vec3 but got ${v.kind} for ${what}`, line, 1, 'semantic');
}
export function asList(v: DslValue, what = 'value', line = 0): DslValue[] {
  if (v.kind === 'list') return v.value;
  throw new DslError(`expected list but got ${v.kind} for ${what}`, line, 1, 'semantic');
}

// ---- type annotation enforcement ----
export function applyType(annot: DslType | undefined, value: DslValue, where: string, line: number): DslValue {
  if (annot === undefined) return value;
  switch (annot) {
    case 'int':
      if (value.kind !== 'int') throw new DslError(`${where}: expected int but got ${value.kind === 'float' ? `non-integer ${value.value}` : value.kind}`, line, 1, 'semantic');
      return value;
    case 'float':
      if (value.kind !== 'int' && value.kind !== 'float') throw new DslError(`${where}: expected float but got ${value.kind}`, line, 1, 'semantic');
      return { kind: 'float', value: value.value };
    case 'vec3':
      if (value.kind !== 'vec3') throw new DslError(`${where}: expected vec3 but got ${value.kind}`, line, 1, 'semantic');
      return value;
    case 'list':
      if (value.kind !== 'list') throw new DslError(`${where}: expected list but got ${value.kind}`, line, 1, 'semantic');
      return value;
  }
}

// ---- scalar builtins (existing v1-v4 closed allowlist; unchanged math) ----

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
 * expression functions shadowing these). All trigonometry is in DEGREES. B3D v5 `vec3`,
 * `vec3(s)`, `dot`, `cross`, `length`, `distance`, `normalize`, `len`, `int`, `float`, and
 * scalar+vec3 `lerp`/`bezier2`/`bezier3`/`hermite`/`catmull` are handled in `evalValue`;
 * those names are reserved here so user `fn`s cannot collide.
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
  // `lerp` also has scalar+vec3 overload dispatched in evalValue; scalar form kept here.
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

  // ===================== B3D v4: extended parametric math =====================

  // ---- parametric curves (scalar; v5 adds per-component vec3 overload in evalValue) ----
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

  // ---- B3D v5 reserved names (handled in evalValue; cannot be shadowed by fn) ----
  vec3: { minArity: 1, maxArity: 3, fn: () => 0 }, // dispatched in evalValue
  dot: { minArity: 2, maxArity: 2, fn: () => 0 },  // dispatched in evalValue
  cross: { minArity: 2, maxArity: 2, fn: () => 0 },// dispatched in evalValue
  length: { minArity: 1, maxArity: 1, fn: () => 0 },// dispatched in evalValue
  distance: { minArity: 2, maxArity: 2, fn: () => 0 },// dispatched in evalValue
  normalize: { minArity: 1, maxArity: 1, fn: () => 0 },// dispatched in evalValue
  len: { minArity: 1, maxArity: 1, fn: () => 0 },  // dispatched in evalValue
  int: { minArity: 1, maxArity: 1, fn: () => 0 },  // dispatched in evalValue
  float: { minArity: 1, maxArity: 1, fn: () => 0 },// dispatched in evalValue
  // ---- B3D v5.5 forward-kinematic chain (handled in callValue; cannot be shadowed) ----
  fk_chain: { minArity: 6, maxArity: 7, fn: () => 0 }, // dispatched in callValue
  // ---- B3D v5.6e pure kinematic orientation helpers (handled in callValue; cannot be shadowed) ----
  segment_rot: { minArity: 2, maxArity: 3, fn: () => 0 }, // dispatched in callValue
  fk_frames: { minArity: 6, maxArity: 7, fn: () => 0 }, // dispatched in callValue
};

/** Set of builtin names (used by the parser for call resolution + reserved call-position names). */
export const BUILTIN_NAMES: ReadonlySet<string> = new Set(Object.keys(BUILTINS));

/** B3D v5 scalar+vec3 overloaded parametric curves. */
export const OVERLOAD_CURVES: ReadonlySet<string> = new Set(['lerp', 'bezier2', 'bezier3', 'hermite', 'catmull']);

// ---------------- B3D v3: pure user functions (`fn`) ----------------

/** Max nesting depth of `fn` calls (direct + mutual recursion). */
export const MAX_FN_DEPTH = 32;

/** Var map; v1-v4 callers may pass `Map<string,number>`; v5 `Map<string,DslValue>`. */
export type VarMap = ReadonlyMap<string, unknown>;

/** B3D v4 resolver for `node.prop` inside Phase-3 `assert`. */
export type NodePropResolver = (node: unknown, prop: NodeProp) => number;

export interface FnEnv {
  /** hoisted user `fn` definitions. */
  fns?: ReadonlyMap<string, FnDef>;
  /** pure module-level `let` constants visible to `fn` bodies + defaults (root scope vars). */
  moduleLets?: ReadonlyMap<string, DslValue>;
  /** B3D v4 `node.prop` resolver; provided only in Phase-3 contract evaluation. */
  resolveNodeProp?: NodePropResolver;
}

const EMPTY_MAP: ReadonlyMap<string, DslValue> = new Map();

/** Signal for `return expr`. */
class FnReturn { constructor(public readonly value: DslValue) {} }

// ===================== scalar evalExpr (back-compat) + rich evalValue =====================

/**
 * B3D v1-v4 scalar entry point, UNCHANGED signature. Returns number; vec3/list in numeric
 * context -> DslError. Comparisons/logic -> 1/0.
 */
export function evalExpr(e: Expr, vars: VarMap, env?: FnEnv, depth = 0): number {
  return asNumber(evalValue(e, vars, env, depth));
}

/** B3D v5 rich evaluator. */
export function evalValue(e: Expr, vars: VarMap, env?: FnEnv, depth = 0): DslValue {
  switch (e.kind) {
    case 'num':
      return num(e.value);
    case 'var': {
      const own = vars.get(e.name);
      if (own !== undefined) return toDsl(own, e.line);
      const c = CONSTS[e.name];
      if (c !== undefined) return num(c);
      throw new DslError(`unknown variable '${e.name}'`, e.line, e.col ?? 1, 'semantic');
    }
    case 'list': {
      if (e.items.length > MAX_LIST_LEN) throw new DslError(`list literal exceeds MAX_LIST_LEN=${MAX_LIST_LEN}`, e.line ?? 0, e.col ?? 1, 'semantic');
      return { kind: 'list', value: e.items.map((it) => cloneValue(evalValue(it, vars, env, depth))) };
    }
    case 'index': {
      const obj = evalValue(e.obj, vars, env, depth);
      const idx = asInt(evalValue(e.index, vars, env, depth), 'index', e.line ?? 0);
      const arr = asList(obj, 'indexed value', e.line ?? 0);
      if (idx < 0 || idx >= arr.length) throw new DslError(`index ${idx} out of bounds [0, ${arr.length})`, e.line ?? 0, e.col ?? 1, 'semantic');
      return cloneValue(arr[idx]!);
    }
    case 'member': {
      const obj = evalValue(e.obj, vars, env, depth);
      const v = asVec3(obj, `member .${e.prop}`, e.line ?? 0);
      return num(e.prop === 'x' ? v[0] : e.prop === 'y' ? v[1] : v[2]);
    }
    case 'unary': {
      if (e.op === '!') return num(asNumber(evalValue(e.arg, vars, env, depth), '!', 0) !== 0 ? 0 : 1);
      const v = evalValue(e.arg, vars, env, depth);
      if (e.op === '+') { if (v.kind === 'list') throw new DslError(`unary + not defined for list`, 0, 1, 'semantic'); return v; } // unary + identity on scalars + vec3
      return negate(v, e.op); // unary -
    }
    case 'bin': {
      // short-circuit boolean logic (scalar)
      if (e.op === '&&') return num(asNumber(evalValue(e.left, vars, env, depth)) !== 0 && asNumber(evalValue(e.right, vars, env, depth)) !== 0 ? 1 : 0);
      if (e.op === '||') return num(asNumber(evalValue(e.left, vars, env, depth)) !== 0 || asNumber(evalValue(e.right, vars, env, depth)) !== 0 ? 1 : 0);
      const l = evalValue(e.left, vars, env, depth);
      const r = evalValue(e.right, vars, env, depth);
      return applyBinValue(e.op, l, r);
    }
    case 'call': return callValue(e.name, e.args, vars, env ?? {}, e.line, e.col ?? 1, depth);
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
      if (!resolver) throw new DslError(`node geometry property '${e.prop}' requires a Phase-3 scene context`, e.line, e.col ?? 1, 'semantic');
      return num(resolver(target, e.prop));
    }
  }
}

function negate(v: DslValue, _op: UnaryOp): DslValue {
  if (v.kind === 'int' || v.kind === 'float') return num(-v.value);
  if (v.kind === 'vec3') return { kind: 'vec3', value: [-v.value[0], -v.value[1], -v.value[2]] };
  throw new DslError(`unary - requires number or vec3, got ${v.kind}`, 0, 1, 'semantic');
}

// ---------------- `fn` invocation (pure; recursion-guarded) ----------------

function callValue(name: string, argExprs: Expr[], callerVars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  // ---- B3D v5 value-level builtins ----
  if (name === 'fk_chain') return evalFkChain(argExprs, callerVars, env, line, col, depth);
  if (name === 'segment_rot') return evalSegmentRot(argExprs, callerVars, env, line, col, depth);
  if (name === 'fk_frames') return evalFkFrames(argExprs, callerVars, env, line, col, depth);
  if (name === 'vec3') return evalVec3Builtin(argExprs, callerVars, env, line, col, depth);
  if (name === 'len') {
    if (argExprs.length !== 1) throw new DslError(`'len' expects 1 arg, got ${argExprs.length}`, line, col, 'semantic');
    return num(asList(evalValue(argExprs[0]!, callerVars, env, depth), 'len', line).length);
  }
  if (name === 'int') {
    if (argExprs.length !== 1) throw new DslError(`'int' expects 1 arg`, line, col, 'semantic');
    return num(intOf(evalValue(argExprs[0]!, callerVars, env, depth), line));
  }
  if (name === 'float') {
    if (argExprs.length !== 1) throw new DslError(`'float' expects 1 arg`, line, col, 'semantic');
    return { kind: 'float', value: asNumber(evalValue(argExprs[0]!, callerVars, env, depth), 'float', line) };
  }
  if (name === 'dot' || name === 'cross' || name === 'length' || name === 'distance' || name === 'normalize') {
    return evalVecBuiltin(name, argExprs, callerVars, env, line, col, depth);
  }
  if (OVERLOAD_CURVES.has(name)) {
    // scalar+vec3 overload; scalar form falls through to closed BUILTINS below when all-scalar.
    const argc = OVERLOAD_CURVES_ARITY[name]!;
    if (argExprs.length !== argc) throw new DslError(`'${name}' expects ${argc} args, got ${argExprs.length}`, line, col, 'semantic');
    const args = argExprs.map((a) => evalValue(a, callerVars, env, depth));
    return applyCurveOverload(name, args, line);
  }

  // ---- existing closed scalar allowlist ----
  const b = BUILTINS[name];
  if (b && name !== 'fk_chain' && name !== 'segment_rot' && name !== 'fk_frames' && name !== 'vec3' && name !== 'dot' && name !== 'cross' && name !== 'length' && name !== 'distance' && name !== 'normalize' && name !== 'len' && name !== 'int' && name !== 'float') {
    if (argExprs.length < b.minArity || argExprs.length > b.maxArity) {
      const want = b.maxArity === Infinity ? `${b.minArity}+` : b.minArity === b.maxArity ? `${b.minArity}` : `${b.minArity}..${b.maxArity}`;
      throw new DslError(`'${name}' expects ${want} args, got ${argExprs.length}`, line, col, 'semantic');
    }
    const args = argExprs.map((a) => asNumber(evalValue(a, callerVars, env, depth), name, line));
    return num(b.fn(args, line));
  }

  // ---- hoisted user fns (pure) ----
  const def = env?.fns?.get(name);
  if (def) return callFn(def, argExprs, callerVars, env, line, col, depth);
  throw new DslError(`unknown function '${name}'`, line, col, 'semantic');
}

const OVERLOAD_CURVES_ARITY: Readonly<Record<string, number>> = { lerp: 3, bezier2: 4, bezier3: 5, hermite: 5, catmull: 5 };

function intOf(v: DslValue, line: number): number {
  const n = asNumber(v, 'int', line);
  if (!Number.isFinite(n)) throw new DslError(`int of non-finite`, line, 1, 'semantic');
  return Math.trunc(n);
}

function evalVec3Builtin(argExprs: Expr[], vars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  if (argExprs.length !== 1 && argExprs.length !== 3) throw new DslError(`'vec3' expects 1 or 3 args, got ${argExprs.length}`, line, col, 'semantic');
  const evalNum = (e: Expr): number => asNumber(evalValue(e, vars, env, depth), 'vec3 component', line);
  if (argExprs.length === 1) {
    const single = evalValue(argExprs[0]!, vars, env, depth);
    if (single.kind === 'vec3') return single; // vec3(v) identity
    const s = evalNum(argExprs[0]!);
    return vec3v(s, s, s); // uniform vec3(s)
  }
  return vec3v(evalNum(argExprs[0]!), evalNum(argExprs[1]!), evalNum(argExprs[2]!));
}

function evalVecBuiltin(name: string, argExprs: Expr[], vars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  const args = argExprs.map((a) => evalValue(a, vars, env, depth));
  if (name === 'length') {
    if (args.length !== 1) throw new DslError(`'length' expects 1 arg`, line, col, 'semantic');
    const v = asVec3(args[0]!, 'length', line); return { kind: 'float', value: Math.hypot(v[0], v[1], v[2]) };
  }
  if (name === 'normalize') {
    if (args.length !== 1) throw new DslError(`'normalize' expects 1 arg`, line, col, 'semantic');
    const v = asVec3(args[0]!, 'normalize', line); const len = Math.hypot(v[0], v[1], v[2]);
    if (len < 1e-12) throw new DslError(`normalize of zero-length vector (|v| < 1e-12)`, line, col, 'semantic');
    return { kind: 'vec3', value: [v[0] / len, v[1] / len, v[2] / len] };
  }
  if (args.length !== 2) throw new DslError(`'${name}' expects 2 args`, line, col, 'semantic');
  const a = asVec3(args[0]!, name, line); const b = asVec3(args[1]!, name, line);
  if (name === 'dot') return { kind: 'float', value: a[0] * b[0] + a[1] * b[1] + a[2] * b[2] };
  if (name === 'distance') return { kind: 'float', value: Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) };
  // cross
  return { kind: 'vec3', value: [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] };
}

// ---- scalar+vec3 curve overload ----
function isVec3(v: DslValue): v is { kind: 'vec3'; value: readonly [number, number, number] } { return v.kind === 'vec3'; }

function applyCurveOverload(name: string, args: DslValue[], line: number): DslValue {
  const anyVec = args.some((a) => a.kind === 'vec3');
  if (!anyVec) {
    // all scalar -> reuse exact scalar formula
    const scalars = args.map((a) => asNumber(a, name, line));
    return num(applyCurveScalar(name, scalars, line));
  }
  // vec3 overload: t (last arg) scalar; others vec3 (or scalar-num for t only); same type for point args
  const t = asNumber(args[args.length - 1]!, `${name} t`, line);
  const pts = args.slice(0, -1).map((a) => {
    if (isVec3(a)) return a.value;
    const s = asNumber(a, name, line); return [s, s, s] as const; // scalar broadcast
  });
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) out[k] = applyCurveScalar(name, pts.map((p) => p[k]!), line, t);
  return { kind: 'vec3', value: out };
}

function applyCurveScalar(name: string, a: number[], line: number, tOverride?: number): number {
  switch (name) {
    case 'lerp': { const [p0, p1, t] = tOverride === undefined ? [a[0]!, a[1]!, a[2]!] : [a[0]!, a[1]!, tOverride]; return p0 + (p1 - p0) * t; }
    case 'bezier2': { const [p0, p1, p2, t] = tOverride === undefined ? [a[0]!, a[1]!, a[2]!, a[3]!] : [a[0]!, a[1]!, a[2]!, tOverride]; const u = 1 - t; return u * u * p0 + 2 * u * t * p1 + t * t * p2; }
    case 'bezier3': { const [p0, p1, p2, p3, t] = tOverride === undefined ? [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!] : [a[0]!, a[1]!, a[2]!, a[3]!, tOverride]; const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; }
    case 'hermite': { const [p0, m0, p1, m1, t] = tOverride === undefined ? [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!] : [a[0]!, a[1]!, a[2]!, a[3]!, tOverride]; const t2 = t * t; const t3 = t2 * t; return (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1; }
    case 'catmull': { const [p0, p1, p2, p3, t] = tOverride === undefined ? [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!] : [a[0]!, a[1]!, a[2]!, a[3]!, tOverride]; const t2 = t * t; const t3 = t2 * t; return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3); }
    default: throw new DslError(`unknown curve '${name}'`, line, 1, 'semantic');
  }
}

function callFn(
  def: FnDef,
  argExprs: Expr[],
  callerVars: VarMap,
  env: FnEnv,
  line: number,
  col: number,
  depth: number,
): DslValue {
  const name = def.name;
  if (depth >= MAX_FN_DEPTH) {
    throw new DslError(`fn recursion depth exceeded MAX_FN_DEPTH=${MAX_FN_DEPTH} calling '${name}'`, line, col, 'semantic');
  }
  const params: StructParam[] = def.params;
  if (argExprs.length > params.length) {
    throw new DslError(`fn '${name}' expects at most ${params.length} args, got ${argExprs.length}`, line, col, 'semantic');
  }
  const moduleLets = env.moduleLets ?? EMPTY_MAP;
  // evaluate explicit args in CALLER scope (caller-locals allowed here only); clone lists for purity
  const explicit: DslValue[] = argExprs.map((a) => {
    const v = cloneValue(evalValue(a, callerVars, env, depth));
    if ((v.kind === 'int' || v.kind === 'float') && !Number.isFinite(v.value)) throw new DslError(`non-finite argument to fn '${name}'`, line, col, 'semantic');
    return v;
  });

  // STRICT PURITY: body scope = module-level lets + params + own lets (NOT caller scope); module lists cloned.
  const scope = new Map<string, DslValue>();
  for (const [k, v] of moduleLets) scope.set(k, cloneValue(v));
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    let value: DslValue;
    if (i < explicit.length) {
      value = explicit[i]!;
    } else if (p.default !== undefined) {
      value = evalValue(p.default, scope, env, depth + 1); // defaults: left->right; module + earlier params
      if ((value.kind === 'int' || value.kind === 'float') && !Number.isFinite(value.value)) throw new DslError(`non-finite default for param '${p.name}' of fn '${name}'`, p.line, p.col, 'semantic');
    } else {
      throw new DslError(`fn '${name}' missing required argument '${p.name}'`, line, col, 'semantic');
    }
    scope.set(p.name, cloneValue(applyType(p.type, value, `fn '${name}' param '${p.name}'`, p.line)));
  }

  let result: DslValue;
  try {
    runFnBlock(def.body, scope, env, depth + 1);
    throw new DslError(`fn '${name}' fell off the end without 'return expr'`, def.line, def.col, 'semantic');
  } catch (sig) {
    if (sig instanceof FnReturn) result = sig.value;
    else throw sig;
  }
  // finiteness on numeric results
  if ((result.kind === 'int' || result.kind === 'float') && !Number.isFinite(result.value)) throw new DslError(`fn '${name}' returned non-finite number`, line, col, 'semantic');
  return applyType(def.returnType, result, `fn '${name}' return`, line);
}

function runFnBlock(stmts: FnStmt[], scope: Map<string, DslValue>, env: FnEnv, depth: number): void {
  for (const s of stmts) runFnStmt(s, scope, env, depth);
}

function runFnStmt(s: FnStmt, scope: Map<string, DslValue>, env: FnEnv, depth: number): void {
  switch (s.kind) {
    case 'let': {
      const v = evalValue(s.expr, scope, env, depth);
      scope.set(s.name, cloneValue(applyType(s.type, v, `let ${s.name}`, s.line)));
      return;
    }
    case 'push': {
      pushInScope(scope, s.name, evalValue(s.expr, scope, env, depth), s.line);
      return;
    }
    case 'if': {
      if (asNumber(evalValue(s.cond, scope, env, depth)) !== 0) runFnBlock(s.then, scope, env, depth);
      else if (s.else) runFnBlock(s.else, scope, env, depth);
      return;
    }
    case 'for': {
      const start = asNumber(evalValue(s.start, scope, env, depth));
      const end = asNumber(evalValue(s.end, scope, env, depth));
      const step = s.step ? asNumber(evalValue(s.step, scope, env, depth)) : 1;
      const values = boundedRange(start, end, step, s.inclusive, s.line, s.col);
      // `for` body runs in `scope`; only LOOP VAR saved/restored. `let`/`push` accumulate.
      const had = scope.has(s.name); const saved = scope.get(s.name);
      try {
        for (const v of values) { scope.set(s.name, num(v)); runFnBlock(s.body, scope, env, depth); }
      } finally {
        if (had) scope.set(s.name, saved!); else scope.delete(s.name);
      }
      return;
    }
    case 'return': {
      throw new FnReturn(cloneValue(evalValue(s.expr, scope, env, depth)));
    }
  }
}

/** `push listIdent expr`: append cloned value; rebind `name` in `scope`; never mutate caller/module. */
export function pushInScope(scope: Map<string, DslValue>, name: string, value: DslValue, line: number): void {
  const cur = scope.get(name);
  if (cur === undefined || cur.kind !== 'list') throw new DslError(`push target '${name}' is not a list`, line, 1, 'semantic');
  if (cur.value.length + 1 > MAX_LIST_LEN) throw new DslError(`list exceeds MAX_LIST_LEN=${MAX_LIST_LEN}`, line, 1, 'semantic');
  // clone-on-write: produce a NEW list; original (caller/module) array never touched.
  scope.set(name, { kind: 'list', value: [...cur.value, cloneValue(value)] });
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

// ---------------- binop ----------------

export function applyBin(op: BinOp, l: number, r: number): number {
  // scalar projection retained for v1-v4
  return asNumber(applyBinValue(op, num(l), num(r)));
}

export function applyBinValue(op: BinOp, l: DslValue, r: DslValue): DslValue {
  const lv = l.kind === 'int' || l.kind === 'float';
  const rv = r.kind === 'int' || r.kind === 'float';
  const lvec = l.kind === 'vec3'; const rvec = r.kind === 'vec3';

  // equality / inequality
  if (op === '==' || op === '!=') {
    let eq: boolean;
    if (lvec && rvec) eq = l.value[0] === r.value[0] && l.value[1] === r.value[1] && l.value[2] === r.value[2];
    else if (lv && rv) eq = (l as { value: number }).value === (r as { value: number }).value;
    else if (l.kind !== r.kind) eq = false;
    else throw new DslError(`cannot compare ${l.kind} with ==`, 0, 1, 'semantic');
    return num(op === '==' ? (eq ? 1 : 0) : (eq ? 0 : 1));
  }

  // boolean logic (scalar) handled by caller; keep total here
  if (op === '&&' || op === '||') {
    const a = asNumber(l); const b = asNumber(r);
    return num(op === '&&' ? (a !== 0 && b !== 0 ? 1 : 0) : (a !== 0 || b !== 0 ? 1 : 0));
  }

  // ordering: scalar only
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    const a = asNumber(l, 'comparison', 0); const b = asNumber(r, 'comparison', 0);
    switch (op) { case '<': return num(a < b ? 1 : 0); case '<=': return num(a <= b ? 1 : 0); case '>': return num(a > b ? 1 : 0); default: return num(a >= b ? 1 : 0); }
  }

  // vec3 arithmetic
  if (l.kind === 'vec3' || r.kind === 'vec3') {
    if (op === '+' || op === '-') {
      if (l.kind !== 'vec3' || r.kind !== 'vec3') throw new DslError(`vec3 ${op} requires both sides vec3; reject vec3 ${op} scalar`, 0, 1, 'semantic');
      const a = l.value; const b = r.value; const s = op === '+' ? 1 : -1;
      return { kind: 'vec3', value: [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]] };
    }
    if (op === '*') {
      if (l.kind === 'vec3' && r.kind === 'vec3') throw new DslError(`vec3 * vec3 not allowed; use dot()`, 0, 1, 'semantic');
      const v = l.kind === 'vec3' ? l.value : (r.kind === 'vec3' ? r.value : null);
      const scalar = l.kind === 'int' || l.kind === 'float' ? l.value : (r.kind === 'int' || r.kind === 'float' ? r.value : null);
      if (v === null || scalar === null) throw new DslError(`vec3 * requires scalar`, 0, 1, 'semantic');
      return { kind: 'vec3', value: [v[0] * scalar, v[1] * scalar, v[2] * scalar] };
    }
    if (op === '/') {
      if (l.kind !== 'vec3' || (r.kind !== 'int' && r.kind !== 'float')) throw new DslError(`vec3 / requires vec3 / scalar`, 0, 1, 'semantic');
      const d = r.value; if (d === 0) throw new DslError(`vec3 division by zero`, 0, 1, 'semantic');
      const v = l.value; return { kind: 'vec3', value: [v[0] / d, v[1] / d, v[2] / d] };
    }
    throw new DslError(`operator '${op}' not defined for vec3`, 0, 1, 'semantic');
  }

  // scalar arithmetic
  const a = asNumber(l, 'arithmetic', 0); const b = asNumber(r, 'arithmetic', 0);
  switch (op) {
    case '+': return num(a + b);
    case '-': return num(a - b);
    case '*': return num(a * b);
    case '/': if (b === 0) throw new DslError('division by zero', 0, 1, 'semantic'); return num(a / b);
    case '%': if (b === 0) throw new DslError('modulo by zero', 0, 1, 'semantic'); return num(a % b);
    default: throw new DslError(`unknown op '${op}'`, 0, 1, 'semantic');
  }
}

/** Evaluate and require a finite number. */
export function evalFinite(e: Expr, vars: VarMap, line: number, env?: FnEnv): number {
  const v = asNumber(evalValue(e, vars, env), 'number', line);
  if (!Number.isFinite(v)) throw new DslError(`non-finite number`, line, 1, 'semantic');
  return v;
}

/** Truthiness for `if` / conditions. */
export function truthy(v: number): boolean { return v !== 0; }

// ===================== B3D v5.5 fk_chain: forward-kinematic articulated chains =====================

/** quaternion `[w,x,y,z]`. */
type Quat = readonly [number, number, number, number];

const LOCAL_X: readonly [number, number, number] = [1, 0, 0];
const LOCAL_Y: readonly [number, number, number] = [0, 1, 0];
const LOCAL_Z: readonly [number, number, number] = [0, 0, 1];

function qMul(a: Quat, b: Quat): Quat {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}
function qNorm(q: Quat): Quat {
  const l = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (l < 1e-12) return [1, 0, 0, 0];
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}
/** quaternion for rotation `angleDeg` about unit `axis`. */
function qAxis(axis: readonly [number, number, number], angleDeg: number): Quat {
  const h = (angleDeg * DEG) / 2; const s = Math.sin(h);
  return [Math.cos(h), axis[0] * s, axis[1] * s, axis[2] * s];
}
/** rotate vec3 by quaternion. */
function qApply(q: Quat, v: readonly [number, number, number]): [number, number, number] {
  const w = q[0]; const x = q[1]; const y = q[2]; const z = q[3];
  const vx = v[0]; const vy = v[1]; const vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (y * vz - z * vy); const ty = 2 * (z * vx - x * vz); const tz = 2 * (x * vy - y * vx);
  // v' = v + w*t + cross(q.xyz, t)
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}
/** quaternion from orthonormal right-handed basis columns (local+X=right,+Y=up,+Z=fwd). */
function qFromBasis(right: readonly [number, number, number], up: readonly [number, number, number], fwd: readonly [number, number, number]): Quat {
  const m00 = right[0]; const m01 = up[0]; const m02 = fwd[0];
  const m10 = right[1]; const m11 = up[1]; const m12 = fwd[1];
  const m20 = right[2]; const m21 = up[2]; const m22 = fwd[2];
  const tr = m00 + m11 + m22;
  let w: number; let x: number; let y: number; let z: number;
  if (tr > 0) {
    const S = Math.sqrt(tr + 1.0) * 2; w = 0.25 * S; x = (m21 - m12) / S; y = (m02 - m20) / S; z = (m10 - m01) / S;
  } else if (m00 > m11 && m00 > m22) {
    const S = Math.sqrt(1.0 + m00 - m11 - m22) * 2; w = (m21 - m12) / S; x = 0.25 * S; y = (m01 + m10) / S; z = (m02 + m20) / S;
  } else if (m11 > m22) {
    const S = Math.sqrt(1.0 + m11 - m00 - m22) * 2; w = (m02 - m20) / S; x = (m01 + m10) / S; y = 0.25 * S; z = (m12 + m21) / S;
  } else {
    const S = Math.sqrt(1.0 + m22 - m00 - m11) * 2; w = (m10 - m01) / S; x = (m02 + m20) / S; y = (m12 + m21) / S; z = 0.25 * S;
  }
  return qNorm([w, x, y, z]);
}

function numList(v: DslValue, what: string, k: number, line: number): number[] {
  const arr = asList(v, what, line);
  if (arr.length !== k) throw new DslError(`fk_chain: '${what}' length ${arr.length} != lengths.length ${k}`, line, 1, 'semantic');
  return arr.map((x, i) => { const n = asNumber(x, `${what}[${i}]`, line); if (!Number.isFinite(n)) throw new DslError(`fk_chain: '${what}[${i}]' non-finite`, line, 1, 'semantic'); return n; });
}

/**
 * `fk_chain(origin, dir, up, lengths, pitchDegs, yawDegs, [rollDegs]) -> list`.
 * Pure forward kinematics. Orthonormal right-handed frame (fwd=local+Z, right=local+X, up=local+Y).
 * Per segment i: pitch about right, yaw about up, roll about fwd (degrees, order pitch->yaw->roll),
 * then advance `J_{i+1} = J_i + fwd' * lengths[i]`. `J0==origin`. Length `k+1`. Re-orthonormalized.
 */
function evalFkChain(argExprs: Expr[], callerVars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  if (argExprs.length !== 6 && argExprs.length !== 7) throw new DslError(`fk_chain expects 6 or 7 args, got ${argExprs.length}`, line, col, 'semantic');
  const origin = asVec3(evalValue(argExprs[0]!, callerVars, env, depth), 'fk_chain origin', line);
  const dirV = asVec3(evalValue(argExprs[1]!, callerVars, env, depth), 'fk_chain dir', line);
  const upV = asVec3(evalValue(argExprs[2]!, callerVars, env, depth), 'fk_chain up', line);
  const lengths = asList(evalValue(argExprs[3]!, callerVars, env, depth), 'fk_chain lengths', line);
  const k = lengths.length;
  const pitch = numList(evalValue(argExprs[4]!, callerVars, env, depth), 'pitchDegs', k, line);
  const yaw = numList(evalValue(argExprs[5]!, callerVars, env, depth), 'yawDegs', k, line);
  const roll = argExprs.length === 7 ? numList(evalValue(argExprs[6]!, callerVars, env, depth), 'rollDegs', k, line) : null;
  const lengthsN = lengths.map((x, i) => { const n = asNumber(x, `lengths[${i}]`, line); if (!Number.isFinite(n)) throw new DslError(`fk_chain: lengths[${i}] non-finite`, line, 1, 'semantic'); return n; });
  const frames = fkFrames(origin, dirV, upV, lengthsN, pitch, yaw, roll, line, col);
  return listv(frames.map((f) => vec3v(f.pos[0], f.pos[1], f.pos[2])));
}

/** B3D v5.6e `fk_frames(...)`. */
function evalFkFrames(argExprs: Expr[], callerVars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  if (argExprs.length !== 6 && argExprs.length !== 7) throw new DslError(`fk_frames expects 6 or 7 args, got ${argExprs.length}`, line, col, 'semantic');
  const origin = asVec3(evalValue(argExprs[0]!, callerVars, env, depth), 'fk_frames origin', line);
  const dirV = asVec3(evalValue(argExprs[1]!, callerVars, env, depth), 'fk_frames dir', line);
  const upV = asVec3(evalValue(argExprs[2]!, callerVars, env, depth), 'fk_frames up', line);
  const lengths = asList(evalValue(argExprs[3]!, callerVars, env, depth), 'fk_frames lengths', line);
  const k = lengths.length;
  const pitch = numList(evalValue(argExprs[4]!, callerVars, env, depth), 'pitchDegs', k, line);
  const yaw = numList(evalValue(argExprs[5]!, callerVars, env, depth), 'yawDegs', k, line);
  const roll = argExprs.length === 7 ? numList(evalValue(argExprs[6]!, callerVars, env, depth), 'rollDegs', k, line) : null;
  const lengthsN = lengths.map((x, i) => { const n = asNumber(x, `lengths[${i}]`, line); if (!Number.isFinite(n)) throw new DslError(`fk_frames: lengths[${i}] non-finite`, line, 1, 'semantic'); return n; });
  const frames = fkFrames(origin, dirV, upV, lengthsN, pitch, yaw, roll, line, col);
  return listv(frames.map((f) => listv([vec3v(f.pos[0], f.pos[1], f.pos[2]), vec3v(f.fwd[0], f.fwd[1], f.fwd[2]), vec3v(f.up[0], f.up[1], f.up[2]), vec3v(f.right[0], f.right[1], f.right[2])])));
}

interface FkFrame { pos: [number, number, number]; right: [number, number, number]; up: [number, number, number]; fwd: [number, number, number]; }

/**
 * Shared quaternion propagation for `fk_chain` + `fk_frames`. Orthonormal right-handed frame
 * (fwd=+Z, right=+X, up=+Y); per segment pitch(right)->yaw(up)->roll(fwd) degrees; advance
 * `J_{i+1}=J_i+fwd*L`; re-orthonormalized. Returns `k+1` frames `[pos,right,up,fwd]`.
 */
function fkFrames(
  origin: readonly [number, number, number],
  dirV: readonly [number, number, number],
  upV: readonly [number, number, number],
  lengthsN: number[],
  pitch: number[],
  yaw: number[],
  roll: number[] | null,
  line: number,
  col: number,
): FkFrame[] {
  const k = lengthsN.length;
  // dir/up non-zero
  const dlen = Math.hypot(dirV[0], dirV[1], dirV[2]);
  const ulen = Math.hypot(upV[0], upV[1], upV[2]);
  if (dlen < 1e-12) throw new DslError(`fk_chain: dir has zero length`, line, col, 'semantic');
  if (ulen < 1e-12) throw new DslError(`fk_chain: up has zero length`, line, col, 'semantic');
  const fwd0: [number, number, number] = [dirV[0] / dlen, dirV[1] / dlen, dirV[2] / dlen];
  const upIn: [number, number, number] = [upV[0] / ulen, upV[1] / ulen, upV[2] / ulen];
  // right = normalize(cross(up, fwd)) so that (right,up,fwd) is right-handed (right×up=fwd); reject collinear
  let rx = upIn[1] * fwd0[2] - upIn[2] * fwd0[1];
  let ry = upIn[2] * fwd0[0] - upIn[0] * fwd0[2];
  let rz = upIn[0] * fwd0[1] - upIn[1] * fwd0[0];
  const rlen = Math.hypot(rx, ry, rz);
  if (rlen < 1e-9) throw new DslError(`fk_chain: dir and up are collinear (cross ~ 0)`, line, col, 'semantic');
  rx /= rlen; ry /= rlen; rz /= rlen;
  const right0: [number, number, number] = [rx, ry, rz];
  const upN0: [number, number, number] = [
    fwd0[1] * rz - fwd0[2] * ry,
    fwd0[2] * rx - fwd0[0] * rz,
    fwd0[0] * ry - fwd0[1] * rx,
  ];

  let Q = qFromBasis(right0, upN0, fwd0);
  const frames: FkFrame[] = [{ pos: [origin[0], origin[1], origin[2]], right: right0, up: upN0, fwd: fwd0 }];
  const cur0 = frames[0]!.pos;
  let cur: [number, number, number] = [cur0[0], cur0[1], cur0[2]];
  for (let i = 0; i < k; i++) {
    Q = qMul(Q, qAxis(LOCAL_X, pitch[i]!));
    Q = qMul(Q, qAxis(LOCAL_Y, yaw[i]!));
    Q = qMul(Q, qAxis(LOCAL_Z, roll ? roll[i]! : 0));
    Q = qNorm(Q);
    const fwdNew = qApply(Q, [0, 0, 1]);
    const upNew = qApply(Q, [0, 1, 0]);
    const rightNew = qApply(Q, [1, 0, 0]);
    const L = lengthsN[i]!;
    cur = [cur[0] + fwdNew[0] * L, cur[1] + fwdNew[1] * L, cur[2] + fwdNew[2] * L];
    frames.push({ pos: [cur[0], cur[1], cur[2]], right: rightNew, up: upNew, fwd: fwdNew });
  }
  return frames;
}

const SEGMENT_ROT_EPS = 1e-9;
const LOCAL_Y_V3 = new THREE.Vector3(0, 1, 0);

/** B3D v5.6e `segment_rot(a,b,[up])`. Minimal XYZ-Euler (degrees) mapping local +Y onto normalize(b-a). */
function evalSegmentRot(argExprs: Expr[], callerVars: VarMap, env: FnEnv, line: number, col: number, depth: number): DslValue {
  if (argExprs.length !== 2 && argExprs.length !== 3) throw new DslError(`segment_rot expects 2 or 3 args, got ${argExprs.length}`, line, col, 'semantic');
  const a = asVec3(evalValue(argExprs[0]!, callerVars, env, depth), 'segment_rot a', line);
  const b = asVec3(evalValue(argExprs[1]!, callerVars, env, depth), 'segment_rot b', line);
  const d = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const dlen = d.length();
  if (!(dlen >= SEGMENT_ROT_EPS)) throw new DslError(`segment_rot: |b - a| < 1e-9`, line, col, 'semantic');
  const dN = d.clone().multiplyScalar(1 / dlen);
  let m: THREE.Matrix4;
  if (argExprs.length === 3) {
    const up = asVec3(evalValue(argExprs[2]!, callerVars, env, depth), 'segment_rot up', line);
    const upV = new THREE.Vector3(up[0], up[1], up[2]);
    if (upV.length() < SEGMENT_ROT_EPS) throw new DslError(`segment_rot: |up| < 1e-9`, line, col, 'semantic');
    // orthonormal basis: Y=dN, Z=normalize(up - dN(dN·up)), X=Y×Z
    const z = upV.clone().sub(dN.clone().multiplyScalar(upV.dot(dN)));
    if (z.length() < SEGMENT_ROT_EPS) throw new DslError(`segment_rot: up collinear with (b - a)`, line, col, 'semantic');
    z.normalize();
    const x = dN.clone().cross(z).normalize();
    // re-orthogonalize Z against X,Y
    const zFinal = x.clone().cross(dN).normalize();
    m = new THREE.Matrix4().makeBasis(x, dN, zFinal);
  } else {
    // minimal rotation aligning +Y -> dN
    const q = new THREE.Quaternion().setFromUnitVectors(LOCAL_Y_V3, dN);
    m = new THREE.Matrix4().makeRotationFromQuaternion(q);
  }
  const e = new THREE.Euler().setFromRotationMatrix(m, 'XYZ');
  return vec3v(e.x * RAD, e.y * RAD, e.z * RAD);
}
