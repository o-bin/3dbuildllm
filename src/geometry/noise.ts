/**
 * B3D v4 deterministic noise (NO `Math.random`).
 *
 * Reuses the same integer hash family as B3D v3 `displace`. All functions are pure,
 * deterministic across runs/platforms, and produce stable output for identical inputs.
 */

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
function smoothstep(t: number): number { return t * t * (3 - 2 * t); }
function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }

/** deterministic integer hash -> [0,1) */
export function hash3(x: number, y: number, z: number, seed: number): number {
  let h = Math.floor(x) * 374761393 + Math.floor(y) * 668265263 + Math.floor(z) * 2147483647 + Math.floor(seed) * 1013904223;
  h = (h ^ (h >>> 13)) * 1274126177;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

/** B3D v4 `hash(seed, idx)` -> [0,1), deterministic integer hash. */
export function hash(seed: number, idx: number): number {
  return hash3(idx, seed, 0, seed ^ 0x5bd1e995);
}

/** seeded 3D value noise in [-1,1], trilinear smoothstep. */
export function valueNoise3(x: number, y: number, z: number, seed: number): number {
  const xi = Math.floor(x); const yi = Math.floor(y); const zi = Math.floor(z);
  const xf = x - xi; const yf = y - yi; const zf = z - zi;
  const u = smoothstep(clamp01(xf)); const v = smoothstep(clamp01(yf)); const w = smoothstep(clamp01(zf));
  const c = (dx: number, dy: number, dz: number): number => hash3(xi + dx, yi + dy, zi + dz, seed) * 2 - 1;
  const c000 = c(0, 0, 0); const c100 = c(1, 0, 0); const c010 = c(0, 1, 0); const c110 = c(1, 1, 0);
  const c001 = c(0, 0, 1); const c101 = c(1, 0, 1); const c011 = c(0, 1, 1); const c111 = c(1, 1, 1);
  const x00 = lerp(c000, c100, u); const x10 = lerp(c010, c110, u);
  const x01 = lerp(c001, c101, u); const x11 = lerp(c011, c111, u);
  const y0 = lerp(x00, x10, v); const y1 = lerp(x01, x11, v);
  return lerp(y0, y1, w);
}

/** B3D v4 `noise3(x,y,z)` in [-1,1]; deterministic `valueNoise3` with seed 0. */
export function noise3(x: number, y: number, z: number): number {
  return valueNoise3(x, y, z, 0);
}

/** B3D v4 `noise1(x)` in [-1,1]; deterministic 1-D value noise. */
export function noise1(x: number): number {
  const xi = Math.floor(x); const xf = x - xi;
  const u = smoothstep(clamp01(xf));
  const a = hash3(xi, 0, 0, 0) * 2 - 1;
  const b = hash3(xi + 1, 0, 0, 0) * 2 - 1;
  return lerp(a, b, u);
}
