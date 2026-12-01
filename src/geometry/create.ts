/**
 * B3D v5 custom primitive kernel.
 * `create mesh` (raw topology) / `create surface` (parametric formula surface) /
 * `create loft` (variable-section organic sweep) -> standard indexed THREE.BufferGeometry
 * (position + normal, outward-pointing, watertight when closed). No `eval`, no `Math.random`, no `any`.
 */
import * as THREE from 'three';
import { DslError } from '../dsl/errors';
import { MAX_TRIS_PER_NODE, recompute, triangleCount } from './modifiers';
import { EDGE_QUANT, DEGENERATE_AREA } from './meshQuery';

/** B3D v5 safety caps (checked BEFORE allocation). */
export const MAX_CREATE_VERTS = 100_000;
export const MAX_TRIS_PER_NODE_CREATE = MAX_TRIS_PER_NODE; // 150_000
// MAX_TOTAL_TRIS = 300_000 enforced by interpreter.checkTotals.

export interface Tri { a: number; b: number; c: number; }

// ---------------- triangle soup -> indexed geometry ----------------

/** quantized position key (reuse meshQuery EDGE_QUANT). */
function keyOf(x: number, y: number, z: number): string {
  return `${Math.round(x / EDGE_QUANT)},${Math.round(y / EDGE_QUANT)},${Math.round(z / EDGE_QUANT)}`;
}

function triArea2(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): number {
  const ux = bx - ax; const uy = by - ay; const uz = bz - az;
  const vx = cx - ax; const vy = cy - ay; const vz = cz - az;
  const cxn = uy * vz - uz * vy; const cyn = uz * vx - ux * vz; const czn = ux * vy - uy * vx;
  return 0.5 * Math.hypot(cxn, cyn, czn);
}

/** signed volume (identical to meshQuery.manifoldReport formula). */
export function signedVolume(pos: ArrayLike<number>, tris: Tri[]): number {
  let v = 0;
  for (const t of tris) {
    const ax = pos[t.a * 3]!; const ay = pos[t.a * 3 + 1]!; const az = pos[t.a * 3 + 2]!;
    const bx = pos[t.b * 3]!; const by = pos[t.b * 3 + 1]!; const bz = pos[t.b * 3 + 2]!;
    const cx = pos[t.c * 3]!; const cy = pos[t.c * 3 + 1]!; const cz = pos[t.c * 3 + 2]!;
    // dot(a, cross(b, c)) / 6
    v += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  return v;
}

/** flip winding of every triangle (b<->c). */
export function flipTriangles(tris: Tri[]): void {
  for (const t of tris) { const tmp = t.b; t.b = t.c; t.c = tmp; }
}

/** outward orientation: flip globally if signed volume < 0. */
export function orientOutward(pos: ArrayLike<number>, tris: Tri[]): void {
  if (signedVolume(pos, tris) < 0) flipTriangles(tris);
}

/**
 * weld co-located vertices (quantized EDGE_QUANT), remap triangles, drop collapsed
 * (repeated-index or quantized-equal-corner or zero-area) triangles. Returns NEW arrays.
 */
export function weldAndDropCollapsed(posIn: number[], trisIn: Tri[]): { pos: number[]; tris: Tri[] } {
  const map = new Map<string, number>();
  const pos: number[] = [];
  const remap: number[] = [];
  for (let i = 0; i < posIn.length / 3; i++) {
    const x = posIn[i * 3]!; const y = posIn[i * 3 + 1]!; const z = posIn[i * 3 + 2]!;
    const k = keyOf(x, y, z);
    let idx = map.get(k);
    if (idx === undefined) { idx = pos.length / 3; map.set(k, idx); pos.push(x, y, z); }
    remap[i] = idx;
  }
  const tris: Tri[] = [];
  for (const t of trisIn) {
    const a = remap[t.a]!; const b = remap[t.b]!; const c = remap[t.c]!;
    if (a === b || b === c || a === c) continue; // collapsed (incl. pole) drop
    const ka = keyOf(pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!);
    const kb = keyOf(pos[b * 3]!, pos[b * 3 + 1]!, pos[b * 3 + 2]!);
    const kc = keyOf(pos[c * 3]!, pos[c * 3 + 1]!, pos[c * 3 + 2]!);
    if (ka === kb || kb === kc || kc === ka) continue;
    const area = triArea2(pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!, pos[b * 3]!, pos[b * 3 + 1]!, pos[b * 3 + 2]!, pos[c * 3]!, pos[c * 3 + 1]!, pos[c * 3 + 2]!);
    if (area < DEGENERATE_AREA) continue;
    tris.push({ a, b, c });
  }
  return { pos, tris };
}

/** build indexed BufferGeometry from welded pos + tris; orient outward; recompute. */
export function geometryFromSoup(pos: number[], tris: Tri[], line: number, orient = true): THREE.BufferGeometry {
  if (tris.length === 0) throw new DslError(`create produced no triangles`, line, 1, 'semantic');
  if (tris.length > MAX_TRIS_PER_NODE) throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE}); got ${tris.length}`, line, 1, 'semantic');
  if (orient) orientOutward(pos, tris);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const idx: number[] = [];
  for (const t of tris) idx.push(t.a, t.b, t.c);
  g.setIndex(idx);
  recompute(g);
  return g;
}

// ---------------- create mesh (raw topology) ----------------

/** Build raw-topology mesh from collected verts + tris (NO weld/orient). */
export function geometryFromRaw(verts: number[], tris: Tri[], line: number): THREE.BufferGeometry {
  const vertCount = verts.length / 3;
  if (vertCount === 0) throw new DslError(`create mesh produced no verts`, line, 1, 'semantic');
  if (vertCount > MAX_CREATE_VERTS) throw new DslError(`create mesh exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');
  if (tris.length === 0) throw new DslError(`create mesh produced no triangles`, line, 1, 'semantic');
  if (tris.length > MAX_TRIS_PER_NODE) throw new DslError(`node exceeds triangle cap (${MAX_TRIS_PER_NODE}); got ${tris.length}`, line, 1, 'semantic');
  for (const v of verts) if (!Number.isFinite(v)) throw new DslError(`create mesh has non-finite vertex`, line, 1, 'semantic');
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  const idx: number[] = [];
  for (const t of tris) idx.push(t.a, t.b, t.c);
  g.setIndex(idx);
  recompute(g);
  return g;
}

// ---------------- create surface ----------------

export interface SurfaceGridOpts {
  uSegs: number;
  vSegs: number;
  uClosed: boolean;
  vClosed: boolean;
  capStart: boolean;
  capEnd: boolean;
  line: number;
}

/** generate `nu*nv` grid points (already evaluated) + caps + weld + orient. */
export function buildSurfaceGeometry(grid: number[][], opts: SurfaceGridOpts): THREE.BufferGeometry {
  const { uSegs, vSegs, uClosed, vClosed, capStart, capEnd, line } = opts;
  const nu = uClosed ? uSegs : uSegs + 1;
  const nv = vClosed ? vSegs : vSegs + 1;
  if (nu * nv > MAX_CREATE_VERTS) throw new DslError(`create surface exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');
  if (grid.length !== nu * nv) throw new DslError(`surface grid size mismatch`, line, 1, 'semantic');

  const pos: number[] = [];
  for (const p of grid) { pos.push(p[0]!, p[1]!, p[2]!); }
  const idx = (iu: number, iv: number): number => iv * nu + iu;
  const nextU = (iu: number): number => (uClosed ? (iu + 1) % uSegs : iu + 1);
  const nextV = (iv: number): number => (vClosed ? (iv + 1) % vSegs : iv + 1);

  const tris: Tri[] = [];
  // canonical cells `tri(a,b,c) + tri(a,c,d)`
  for (let iv = 0; iv < nv; iv++) {
    for (let iu = 0; iu < nu; iu++) {
      const uOK = uClosed || iu + 1 < nu;
      const vOK = vClosed || iv + 1 < nv;
      if (!uOK || !vOK) continue;
      const a = idx(iu, iv); const b = idx(nextU(iu), iv); const c = idx(nextU(iu), nextV(iv)); const d = idx(iu, nextV(iv));
      tris.push({ a, b, c });
      tris.push({ a, b: c, c: d });
    }
  }

  // ---- centroid caps ----
  const ring0: number[] = [];
  const ring1: number[] = [];
  const m = nu;
  for (let iu = 0; iu < m; iu++) ring0.push(idx(iu, 0));
  for (let iu = 0; iu < m; iu++) ring1.push(idx(iu, vClosed ? 0 : nv - 1)); // v=1 ring

  const centroidOf = (indices: number[]): [number, number, number] => {
    let cx = 0; let cy = 0; let cz = 0;
    for (const i of indices) { cx += pos[i * 3]!; cy += pos[i * 3 + 1]!; cz += pos[i * 3 + 2]!; }
    const n = indices.length || 1; return [cx / n, cy / n, cz / n];
  };

  if (capStart && !vClosed) {
    const C = centroidOf(ring0); const ci = pos.length / 3; pos.push(C[0], C[1], C[2]);
    for (let iu = 0; iu < m; iu++) { const next = (iu + 1) % m; tris.push({ a: ci, b: ring0[next]!, c: ring0[iu]! }); }
  }
  if (capEnd && !vClosed) {
    const C = centroidOf(ring1); const ci = pos.length / 3; pos.push(C[0], C[1], C[2]);
    for (let iu = 0; iu < m; iu++) { const next = (iu + 1) % m; tris.push({ a: ci, b: ring1[iu]!, c: ring1[next]! }); }
  }

  const welded = weldAndDropCollapsed(pos, tris);
  return geometryFromSoup(welded.pos, welded.tris, line, true);
}

// ---------------- create loft ----------------

export interface LoftOpts { uClosed: boolean; capStart: boolean; capEnd: boolean; line: number; }

/** rings: list of rings; each ring list of [x,y,z]. */
export function buildLoftGeometry(rings: number[][][], opts: LoftOpts): THREE.BufferGeometry {
  const { uClosed, capStart, capEnd, line } = opts;
  const k = rings.length;
  if (k < 2) throw new DslError(`create loft requires at least 2 rings`, line, 1, 'semantic');
  const N = rings[0]!.length;
  if (N < 3) throw new DslError(`loft ring must have >= 3 points`, line, 1, 'semantic');
  for (let r = 0; r < k; r++) {
    if (rings[r]!.length !== N) throw new DslError(`loft ring ${r} has ${rings[r]!.length} points; expected ${N}`, line, 1, 'semantic');
    for (const p of rings[r]!) for (const c of p) if (!Number.isFinite(c)) throw new DslError(`loft ring has non-finite coordinate`, line, 1, 'semantic');
  }
  if (k * N > MAX_CREATE_VERTS) throw new DslError(`create loft exceeds MAX_CREATE_VERTS=${MAX_CREATE_VERTS}`, line, 1, 'semantic');

  const nu = N; const nv = k;
  const pos: number[] = [];
  for (let iv = 0; iv < nv; iv++) for (let iu = 0; iu < nu; iu++) { const p = rings[iv]![iu]!; pos.push(p[0]!, p[1]!, p[2]!); }
  const idx = (iu: number, iv: number): number => iv * nu + iu;
  const nextU = (iu: number): number => (uClosed ? (iu + 1) % N : iu + 1);

  const tris: Tri[] = [];
  for (let iv = 0; iv < nv - 1; iv++) {
    for (let iu = 0; iu < nu; iu++) {
      if (!uClosed && iu + 1 >= nu) continue;
      const a = idx(iu, iv); const b = idx(nextU(iu), iv); const c = idx(nextU(iu), iv + 1); const d = idx(iu, iv + 1);
      tris.push({ a, b, c }); tris.push({ a, b: c, c: d });
    }
  }
  // ---- caps ----
  const m = nu;
  const ring0: number[] = []; const ring1: number[] = [];
  for (let iu = 0; iu < m; iu++) { ring0.push(idx(iu, 0)); ring1.push(idx(iu, nv - 1)); }
  const centroidOf = (indices: number[]): [number, number, number] => {
    let cx = 0; let cy = 0; let cz = 0;
    for (const i of indices) { cx += pos[i * 3]!; cy += pos[i * 3 + 1]!; cz += pos[i * 3 + 2]!; }
    const n = indices.length || 1; return [cx / n, cy / n, cz / n];
  };
  if (capStart) { const C = centroidOf(ring0); const ci = pos.length / 3; pos.push(C[0], C[1], C[2]); for (let iu = 0; iu < m; iu++) { const next = (iu + 1) % m; tris.push({ a: ci, b: ring0[next]!, c: ring0[iu]! }); } }
  if (capEnd) { const C = centroidOf(ring1); const ci = pos.length / 3; pos.push(C[0], C[1], C[2]); for (let iu = 0; iu < m; iu++) { const next = (iu + 1) % m; tris.push({ a: ci, b: ring1[iu]!, c: ring1[next]! }); } }

  const welded = weldAndDropCollapsed(pos, tris);
  return geometryFromSoup(welded.pos, welded.tris, line, true);
}

/** re-export count. */
export { triangleCount };
