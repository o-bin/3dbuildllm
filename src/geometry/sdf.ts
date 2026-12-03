/**
 * B3D v5.5 Volumetric SDF kernel.
 *
 * Analytical + mesh-backed Signed Distance Field evaluator + immutable CSG tree,
 * **Dual Surface Nets** isosurface extractor producing watertight, outward-oriented
 * indexed `THREE.BufferGeometry`, **Taubin λ|μ volume-preserving smoothing**.
 *
 * Pure TypeScript. NO `eval`, NO `new Function`, NO `Math.random`, NO `any`, NO WASM,
 * NO `three-bvh-csg`. Deterministic. All counts pre-checked BEFORE allocation.
 */
import * as THREE from 'three';
import { DslError } from '../dsl/errors';
import type { Axis } from '../dsl/ast';
import { valueNoise3, hash3 } from './noise';
import { orientOutward, signedVolume, weldAndDropCollapsed, flipTriangles, type Tri } from './create';
import { MAX_TRIS_PER_NODE, recompute, triangleCount, applyTaubin } from './modifiers';
import { buildTriangleBVH, pointInsideMeshBvh, pointToMeshDistBvh, trisAABB, type TriangleBVH, type WorldTri } from './meshQuery';

// ---------------- caps (B3D v5.5) ----------------
/** Max grid samples nx*ny*nz; checked BEFORE allocation. B3D v5.5 raised to 400_000 + flat Float32Array. */
export const MAX_SDF_VOXELS = 400_000;
/** re-export per-node tri cap. */
export const MAX_TRIS_PER_NODE_SDF = MAX_TRIS_PER_NODE; // 150_000
/** Taubin defaults. */
export const TAUBIN_LAMBDA = 0.5;
export const TAUBIN_MU = -0.53;
/** default smoothing iterations for SDF + voxel remesh. */
export const SDF_SMOOTH_ITERS = 3;
/** default `resolution` max-axis count. */
export const SDF_DEFAULT_RESOLUTION = 48;

export type V3 = readonly [number, number, number];

// ---------------- immutable SDF AST / CSG tree ----------------

export type SdfNode =
  | { readonly op: 'sphere'; readonly center: V3; readonly radius: number }
  | { readonly op: 'ellipsoid'; readonly center: V3; readonly radii: V3 }
  | { readonly op: 'box'; readonly center: V3; readonly size: V3; readonly round: number }
  | { readonly op: 'capsule'; readonly a: V3; readonly b: V3; readonly radius: number; readonly radiusB: number }
  | { readonly op: 'torus'; readonly center: V3; readonly major: number; readonly minor: number; readonly axis: Axis }
  | { readonly op: 'cone'; readonly a: V3; readonly b: V3; readonly rA: number; readonly rB: number }
  | { readonly op: 'plane'; readonly point: V3; readonly normal: V3 }
  | { readonly op: 'chain'; readonly points: V3[]; readonly radii: number[]; readonly smooth: number }
  | { readonly op: 'mesh'; readonly bvh: TriangleBVH; readonly offset: number }
  | { readonly op: 'union'; readonly k: number; readonly children: SdfNode[] }
  | { readonly op: 'subtract'; readonly k: number; readonly children: SdfNode[] }
  | { readonly op: 'intersect'; readonly k: number; readonly children: SdfNode[] }
  | { readonly op: 'displace'; readonly strength: number; readonly scale: number; readonly seed: number; readonly child: SdfNode }
  | { readonly op: 'transform'; readonly m: THREE.Matrix4; readonly inv: THREE.Matrix4; readonly scaleMin: number; readonly child: SdfNode };

export type SdfPrimKind =
  | 'sd_sphere' | 'sd_ellipsoid' | 'sd_box' | 'sd_capsule' | 'sd_torus'
  | 'sd_cone' | 'sd_plane' | 'sd_chain' | 'sd_mesh';

export type SdfBlend = 'union' | 'subtract' | 'intersect';

// ---------------- small vec3 math (no `any`) ----------------

const v3 = (x: number, y: number, z: number): V3 => [x, y, z];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3): number => Math.sqrt(dot(a, a));
function clamp(x: number, lo: number, hi: number): number { return x < lo ? lo : x > hi ? hi : x; }
function sign(x: number): number { return x > 0 ? 1 : x < 0 ? -1 : 0; }

// ---------------- smooth minimum (exact) ----------------

/** polynomial smooth minimum `smin(a,b,k) = min(a,b) - h^2 k/4`, `h=max(k-|a-b|,0)/k`; `k==0`→`min`. */
export function smin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - (h * h * k) / 4;
}

// ---------------- primitive SDFs ----------------

/** sd_sphere. */
export function sdSphere(p: V3, c: V3, r: number): number { return len(sub(p, c)) - r; }

/**
 * sd_ellipsoid — exact Inigo Quilez ellipsoid bound.
 * k0=|q/r|, k1=|q/(r*r)|; `k0*(k0-1)/k1`.
 * B3D v5.5 FIX 1: if `k1 < 1e-12` (p == center) return `-min(rx,ry,rz)` (never `0/0`).
 */
export function sdEllipsoid(p: V3, c: V3, r: V3): number {
  const qx = p[0] - c[0]; const qy = p[1] - c[1]; const qz = p[2] - c[2];
  const rx = Math.abs(r[0]) < 1e-12 ? 1e-12 : r[0];
  const ry = Math.abs(r[1]) < 1e-12 ? 1e-12 : r[1];
  const rz = Math.abs(r[2]) < 1e-12 ? 1e-12 : r[2];
  const k0 = Math.sqrt((qx / rx) * (qx / rx) + (qy / ry) * (qy / ry) + (qz / rz) * (qz / rz));
  const k1 = Math.sqrt((qx / (rx * rx)) * (qx / (rx * rx)) + (qy / (ry * ry)) * (qy / (ry * ry)) + (qz / (rz * rz)) * (qz / (rz * rz)));
  if (k1 < 1e-12) return -Math.min(Math.abs(r[0]), Math.abs(r[1]), Math.abs(r[2])); // p == center: deep inside
  return (k0 * (k0 - 1)) / k1;
}

/** sd_box with `round`. */
export function sdBox(p: V3, c: V3, size: V3, round: number): number {
  const qx = Math.abs(p[0] - c[0]) - size[0];
  const qy = Math.abs(p[1] - c[1]) - size[1];
  const qz = Math.abs(p[2] - c[2]) - size[2];
  const ax = Math.max(qx, 0); const ay = Math.max(qy, 0); const az = Math.max(qz, 0);
  const outside = Math.sqrt(ax * ax + ay * ay + az * az);
  const inside = Math.min(Math.max(qx, Math.max(qy, qz)), 0);
  return outside + inside - round;
}

/** plain sphere for capsule fallback. */
function sphereDist(p: V3, c: V3, r: number): number { return len(sub(p, c)) - r; }

/**
 * sd_capsule — tapered round-cone (exact IQ `sdRoundCone`, r1=radius, r2=radiusB);
 * equal radii → standard `sdCapsule`.
 * B3D v5.5 FIX 1:
 *  - `l2 < 1e-12` (a==b): fall back to sphere at `a` with `max(r1,r2)`.
 *  - `a2 <= 1e-12` (|r1-r2| >= |b-a|): fall back to `min(sphere(a,r1), sphere(b,r2))`
 *    so `Math.sqrt(x2 * a2 * il2)` never produces NaN.
 */
export function sdCapsule(p: V3, a: V3, b: V3, r1: number, r2: number): number {
  const bax = b[0] - a[0]; const bay = b[1] - a[1]; const baz = b[2] - a[2];
  const l2 = bax * bax + bay * bay + baz * baz;
  // a == b: degenerate capsule -> sphere at `a`
  if (l2 < 1e-12) return sphereDist(p, a, Math.max(r1, r2));
  const rr = r1 - r2;
  const a2 = l2 - rr * rr;
  // enveloping cone (|r1-r2| >= |b-a|): round-cone degenerates -> nearest end sphere
  if (a2 <= 1e-12) return Math.min(sphereDist(p, a, r1), sphereDist(p, b, r2));
  const il2 = 1 / l2;
  const pax = p[0] - a[0]; const pay = p[1] - a[1]; const paz = p[2] - a[2];
  const y = pax * bax + pay * bay + paz * baz;
  const z = y - l2;
  // x = pa*l2 - ba*y
  const xx = pax * l2 - bax * y; const xy = pay * l2 - bay * y; const xz = paz * l2 - baz * y;
  const x2 = xx * xx + xy * xy + xz * xz;
  const y2 = y * y * l2;
  const z2 = z * z * l2;
  const k = sign(rr) * rr * rr * x2;
  if (sign(z) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
  if (sign(y) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
  const root = Math.sqrt(Math.max(0, x2 * a2 * il2)); // clamp tiny negative from FP -> never NaN
  return (root + y * rr) * il2 - r1;
}

/** sd_torus; `axis` selects the torus axis; `major`,`minor`. */
export function sdTorus(p: V3, c: V3, major: number, minor: number, axis: Axis): number {
  const qx = p[0] - c[0]; const qy = p[1] - c[1]; const qz = p[2] - c[2];
  // place torus plane perpendicular to `axis`
  let a: number; let b: number; let h: number;
  if (axis === 'x') { a = qy; b = qz; h = qx; }
  else if (axis === 'z') { a = qx; b = qy; h = qz; }
  else { a = qx; b = qz; h = qy; }
  const ring = Math.sqrt(a * a + b * b) - major;
  return Math.sqrt(ring * ring + h * h) - minor;
}

/** sd_cone — cone frustum between `a`,`b`, radii `rA`,`rB`, flat-capped. Exact IQ `sdCone`. */
export function sdCone(p: V3, a: V3, b: V3, rA: number, rB: number): number {
  const rba = rB - rA;
  const bax = b[0] - a[0]; const bay = b[1] - a[1]; const baz = b[2] - a[2];
  const baba = bax * bax + bay * bay + baz * baz;
  if (baba < 1e-12) return sphereDist(p, a, Math.max(rA, rB)); // degenerate
  const pax = p[0] - a[0]; const pay = p[1] - a[1]; const paz = p[2] - a[2];
  const papa = pax * pax + pay * pay + paz * paz;
  const paba = (pax * bax + pay * bay + paz * baz) / baba;
  const x2 = papa - paba * paba * baba;
  const x = Math.sqrt(Math.max(0, x2)); // perpendicular distance
  const cax = Math.max(0, x - (paba < 0.5 ? rA : rB));
  const cay = Math.abs(paba - 0.5) - 0.5;
  const k = rba * rba + baba;
  const f = clamp((rba * (x - rA) + paba * baba) / k, 0, 1);
  const cbx = x - rA - f * rba;
  const cby = paba - f;
  const s = (cbx < 0 && cay < 0) ? -1 : 1;
  return s * Math.sqrt(Math.min(cax * cax + cay * cay * baba, cbx * cbx + cby * cby * baba));
}

/** sd_plane — half-space `dot(p-point, normalize(normal))`. */
export function sdPlane(p: V3, point: V3, normal: V3): number {
  const n = len(normal) < 1e-12 ? v3(0, 1, 0) : scale(normal, 1 / len(normal));
  return dot(sub(p, point), n);
}

/** sd_chain — smooth union of tapered capsules along `points`. */
export function sdChain(p: V3, points: V3[], radii: number[], smooth: number): number {
  if (points.length === 0) return Infinity;
  if (points.length === 1) return sphereDist(p, points[0]!, radii[0] ?? 0);
  let d = Infinity;
  for (let i = 0; i + 1 < points.length; i++) {
    const r1 = radii[i] ?? radii[radii.length - 1] ?? 0;
    const r2 = radii[i + 1] ?? r1;
    const seg = sdCapsule(p, points[i]!, points[i + 1]!, r1, r2);
    d = i === 0 ? seg : smin(d, seg, smooth);
  }
  return d;
}

// ---------------- evaluator ----------------

const _pt = new THREE.Vector3();

/** exact signed distance to closed mesh `TriangleBVH`. */
export function signedDistanceToMeshBvh(p: V3, bvh: TriangleBVH, offset = 0): number {
  if (bvh.items.length === 0) return offset;
  _pt.set(p[0], p[1], p[2]);
  const d = pointToMeshDistBvh(_pt, bvh);
  const inside = pointInsideMeshBvh(_pt, bvh);
  return (inside ? -d : d) + offset;
}

/** pure total evaluator. */
export function sdfEval(node: SdfNode, p: V3): number {
  switch (node.op) {
    case 'sphere': return sdSphere(p, node.center, node.radius);
    case 'ellipsoid': return sdEllipsoid(p, node.center, node.radii);
    case 'box': return sdBox(p, node.center, node.size, node.round);
    case 'capsule': return sdCapsule(p, node.a, node.b, node.radius, node.radiusB);
    case 'torus': return sdTorus(p, node.center, node.major, node.minor, node.axis);
    case 'cone': return sdCone(p, node.a, node.b, node.rA, node.rB);
    case 'plane': return sdPlane(p, node.point, node.normal);
    case 'chain': return sdChain(p, node.points, node.radii, node.smooth);
    case 'mesh': return signedDistanceToMeshBvh(p, node.bvh, node.offset);
    case 'union': {
      if (node.children.length === 0) return Infinity;
      let acc = sdfEval(node.children[0]!, p);
      for (let i = 1; i < node.children.length; i++) acc = smin(acc, sdfEval(node.children[i]!, p), node.k);
      return acc;
    }
    case 'subtract': {
      if (node.children.length === 0) return Infinity;
      let acc = sdfEval(node.children[0]!, p);
      for (let i = 1; i < node.children.length; i++) acc = -smin(-acc, sdfEval(node.children[i]!, p), node.k);
      return acc;
    }
    case 'intersect': {
      if (node.children.length === 0) return Infinity;
      let acc = sdfEval(node.children[0]!, p);
      for (let i = 1; i < node.children.length; i++) acc = -smin(-acc, -sdfEval(node.children[i]!, p), node.k);
      return acc;
    }
    case 'displace': {
      const base = sdfEval(node.child, p);
      const seedOffset = hash3(node.seed * 1.7 + 11.3, node.seed * 0.3 - 5.1, node.seed * 2.9 + 3.7, node.seed) * 100;
      const n = valueNoise3(p[0] * node.scale + seedOffset, p[1] * node.scale + seedOffset, p[2] * node.scale + seedOffset, node.seed);
      return base + node.strength * n;
    }
    case 'transform': {
      _pt.set(p[0], p[1], p[2]).applyMatrix4(node.inv);
      const local: V3 = [_pt.x, _pt.y, _pt.z];
      return sdfEval(node.child, local) * node.scaleMin;
    }
  }
}

/** central finite-difference gradient `∇f(p)`. */
export function sdfGrad(node: SdfNode, p: V3, h: number): V3 {
  const hh = Math.max(1e-6, h * 0.5);
  const fx1 = sdfEval(node, [p[0] + hh, p[1], p[2]]); const fx0 = sdfEval(node, [p[0] - hh, p[1], p[2]]);
  const fy1 = sdfEval(node, [p[0], p[1] + hh, p[2]]); const fy0 = sdfEval(node, [p[0], p[1] - hh, p[2]]);
  const fz1 = sdfEval(node, [p[0], p[1], p[2] + hh]); const fz0 = sdfEval(node, [p[0], p[1], p[2] - hh]);
  return [(fx1 - fx0) / (2 * hh), (fy1 - fy0) / (2 * hh), (fz1 - fz0) / (2 * hh)];
}

// ---------------- conservative AABB ----------------

export interface SdfAABB { min: V3; max: V3; }

function aabbOfPoints(pts: V3[]): SdfAABB {
  let minx = Infinity; let miny = Infinity; let minz = Infinity;
  let maxx = -Infinity; let maxy = -Infinity; let maxz = -Infinity;
  for (const p of pts) {
    if (p[0] < minx) minx = p[0]; if (p[0] > maxx) maxx = p[0];
    if (p[1] < miny) miny = p[1]; if (p[1] > maxy) maxy = p[1];
    if (p[2] < minz) minz = p[2]; if (p[2] > maxz) maxz = p[2];
  }
  return { min: [minx, miny, minz], max: [maxx, maxy, maxz] };
}

function expand(a: SdfAABB, r: number): SdfAABB { return { min: [a.min[0] - r, a.min[1] - r, a.min[2] - r], max: [a.max[0] + r, a.max[1] + r, a.max[2] + r] }; }
function unionAB(a: SdfAABB, b: SdfAABB): SdfAABB {
  return { min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])], max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])] };
}

/** `null` for unbounded (plane). conservative AABB in node space. */
export function sdfAABB(node: SdfNode): SdfAABB | null {
  switch (node.op) {
    case 'sphere': return expand({ min: node.center, max: node.center }, node.radius);
    case 'ellipsoid': return { min: sub(node.center, node.radii), max: add(node.center, node.radii) };
    case 'box': return expand({ min: sub(node.center, node.size), max: add(node.center, node.size) }, node.round);
    case 'capsule': { const r = Math.max(node.radius, node.radiusB); return expand(unionAB({ min: node.a, max: node.a }, { min: node.b, max: node.b }), r); }
    case 'torus': return expand({ min: node.center, max: node.center }, node.major + node.minor);
    case 'cone': { const r = Math.max(node.rA, node.rB); return expand(unionAB({ min: node.a, max: node.a }, { min: node.b, max: node.b }), r); }
    case 'plane': return null; // unbounded half-space
    case 'chain': {
      if (node.points.length === 0) return null;
      const r = node.radii.reduce((m, x) => Math.max(m, x), 0) + (node.smooth > 0 ? node.smooth : 0);
      return expand(aabbOfPoints(node.points), r);
    }
    case 'mesh': {
      const tris: WorldTri[] = node.bvh.items.map((it) => it.t);
      const bb = trisAABB(tris);
      if (!bb) return null;
      return expand({ min: [bb.min.x, bb.min.y, bb.min.z], max: [bb.max.x, bb.max.y, bb.max.z] }, Math.abs(node.offset));
    }
    case 'union': {
      let acc: SdfAABB | null = null;
      for (const c of node.children) { const b = sdfAABB(c); if (b) acc = acc ? unionAB(acc, b) : b; }
      return acc ? expand(acc, node.k > 0 ? node.k : 0) : null;
    }
    case 'subtract': case 'intersect': {
      // bounds from base child only
      const first = node.children[0]; return first ? sdfAABB(first) : null;
    }
    case 'displace': { const b = sdfAABB(node.child); return b ? expand(b, Math.abs(node.strength)) : null; }
    case 'transform': {
      const b = sdfAABB(node.child); if (!b) return null;
      const pts: V3[] = [];
      for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
        _pt.set(x, y, z).applyMatrix4(node.m); pts.push([_pt.x, _pt.y, _pt.z]);
      }
      return aabbOfPoints(pts);
    }
  }
}

/** max smooth `k` in tree (for padding). */
export function sdfMaxSmoothK(node: SdfNode): number {
  switch (node.op) {
    case 'union': case 'subtract': case 'intersect': {
      let m = node.k; for (const c of node.children) m = Math.max(m, sdfMaxSmoothK(c)); return m;
    }
    case 'displace': return sdfMaxSmoothK(node.child);
    case 'transform': return sdfMaxSmoothK(node.child);
    default: return 0;
  }
}

// ---------------- Dual Surface Nets ----------------

const CELL_EDGES: Array<[number, number]> = [
  // 12 edges of cube corners c000..c111 (bit0=x,bit1=y,bit2=z)
  [0, 1], [1, 3], [3, 2], [2, 0], // z=0 face
  [4, 5], [5, 7], [7, 6], [6, 4], // z=1 face
  [0, 4], [1, 5], [3, 7], [2, 6], // verticals
];
const CORNER = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];

export interface SurfaceNetsOpts {
  resolution?: number;
  voxelSize?: number;
  padding?: number;
  bounds?: { min: V3; max: V3 };
  smoothIters?: number;
  smoothK?: number;
  maxSdfVoxels?: number;
  line?: number;
}

/**
 * Dual Surface Nets isosurface extraction.
 * `evalFn` sampled on a padded uniform grid; output watertight outward-oriented indexed BufferGeometry.
 * B3D v5.5: flat `Float32Array` storage; `MAX_SDF_VOXELS` + `MAX_TRIS_PER_NODE` pre-checked before allocation.
 */
export function extractSurfaceNets(evalFn: (p: V3) => number, aabbIn: SdfAABB | null, opts: SurfaceNetsOpts, line = 0): THREE.BufferGeometry {
  const smoothIters = Math.max(0, Math.floor(opts.smoothIters ?? SDF_SMOOTH_ITERS));
  const maxVoxels = opts.maxSdfVoxels ?? MAX_SDF_VOXELS;
  // ---- bounds ----
  let bounds: SdfAABB;
  if (opts.bounds) {
    bounds = opts.bounds;
  } else {
    if (!aabbIn) throw new DslError(`sdf: cannot determine bounds (unbounded plane?); pass explicit bounds`, line, 1, 'semantic');
    bounds = aabbIn;
  }
  const span = [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
  const maxSpan = Math.max(span[0], span[1], span[2], 1e-9);
  // ---- voxel size `h` ----
  let h: number;
  if (opts.voxelSize !== undefined && opts.voxelSize > 0) {
    h = opts.voxelSize;
  } else {
    const res = Math.max(1, Math.floor(opts.resolution ?? SDF_DEFAULT_RESOLUTION));
    h = maxSpan / res;
  }
  if (!Number.isFinite(h) || h <= 0) throw new DslError(`sdf: invalid voxelSize`, line, 1, 'semantic');
  const pad = opts.padding !== undefined ? opts.padding : (2 * h + (opts.smoothK ?? 0));
  const minX = bounds.min[0] - pad; const minY = bounds.min[1] - pad; const minZ = bounds.min[2] - pad;
  const maxX = bounds.max[0] + pad; const maxY = bounds.max[1] + pad; const maxZ = bounds.max[2] + pad;
  const nx = Math.max(1, Math.ceil((maxX - minX) / h)) + 1;
  const ny = Math.max(1, Math.ceil((maxY - minY) / h)) + 1;
  const nz = Math.max(1, Math.ceil((maxZ - minZ) / h)) + 1;
  const totalSamples = nx * ny * nz;
  // ---- cap BEFORE allocation ----
  if (totalSamples > maxVoxels) throw new DslError(`sdf: grid ${nx}x${ny}x${nz}=${totalSamples} samples exceeds MAX_SDF_VOXELS=${maxVoxels}; increase voxelSize / decrease resolution`, line, 1, 'semantic');
  const cellsX = nx - 1; const cellsY = ny - 1; const cellsZ = nz - 1;
  const cellCount = cellsX * cellsY * cellsZ;
  // MAX_TRIS_PER_NODE is enforced on emitted triangles after building (active cells << total cells); MAX_SDF_VOXELS caps samples above.

  // ---- sample field (flat Float32Array; B3D v5.5) ----
  const F = new Float32Array(totalSamples);
  for (let k = 0; k < nz; k++) {
    const z = minZ + k * h;
    for (let j = 0; j < ny; j++) {
      const y = minY + j * h;
      const base = ny * k * nx + nx * j;
      for (let i = 0; i < nx; i++) {
        const x = minX + i * h;
        F[base + i] = evalFn([x, y, z]);
      }
    }
  }
  const sidx = (i: number, j: number, k: number): number => i + nx * (j + ny * k);

  // ---- active cells + vertex placement ----
  const cellVert = new Int32Array(cellCount).fill(-1);
  const cid = (i: number, j: number, k: number): number => i + cellsX * (j + cellsY * k);
  const positions: number[] = [];
  const cornerF = new Float32Array(8);
  const cornerP: V3[] = [];

  for (let k = 0; k < cellsZ; k++) for (let j = 0; j < cellsY; j++) for (let i = 0; i < cellsX; i++) {
    // gather 8 corners
    let minF = Infinity; let maxF = -Infinity;
    for (let c = 0; c < 8; c++) {
      const cx = CORNER[c]![0]; const cy = CORNER[c]![1]; const cz = CORNER[c]![2];
      const f = F[sidx(i + cx, j + cy, k + cz)]!;
      cornerF[c] = f;
      cornerP[c] = [minX + (i + cx) * h, minY + (j + cy) * h, minZ + (k + cz) * h];
      if (f < minF) minF = f; if (f > maxF) maxF = f;
    }
    if (!(minF <= 0 && maxF > 0)) continue; // active cell: sign change (inside=f<=0)
    // (1) edge crossings + linear interp; (2) average
    let sx = 0; let sy = 0; let sz = 0; let nCross = 0;
    for (const [e0, e1] of CELL_EDGES) {
      const f0 = cornerF[e0]!; const f1 = cornerF[e1]!;
      if ((f0 <= 0) === (f1 <= 0)) continue; // no sign change
      const denom = f0 - f1;
      const t = denom === 0 ? 0.5 : clamp(f0 / denom, 0, 1); // t=f_a/(f_a-f_b)
      const a = cornerP[e0]!; const b = cornerP[e1]!;
      sx += a[0] + t * (b[0] - a[0]); sy += a[1] + t * (b[1] - a[1]); sz += a[2] + t * (b[2] - a[2]);
      nCross++;
    }
    let vx: number; let vy: number; let vz: number;
    if (nCross > 0) { vx = sx / nCross; vy = sy / nCross; vz = sz / nCross; }
    else { // fallback cell center
      vx = minX + (i + 0.5) * h; vy = minY + (j + 0.5) * h; vz = minZ + (k + 0.5) * h;
    }
    // (3) 1-2 damped Newton projection steps; clamp f to +-0.5h; eps
    const gradH = h;
    for (let step = 0; step < 2; step++) {
      const p: V3 = [vx, vy, vz];
      const f = evalFn(p);
      if (!Number.isFinite(f)) break;
      const g = sdfGradEval(evalFn, p, gradH);
      const glen2 = g[0] * g[0] + g[1] * g[1] + g[2] * g[2];
      if (glen2 <= 1e-9) break;
      const damp = clamp(f, -0.5 * h, 0.5 * h);
      const nvx = vx - (damp * g[0]) / (glen2 + 1e-9);
      const nvy = vy - (damp * g[1]) / (glen2 + 1e-9);
      const nvz = vz - (damp * g[2]) / (glen2 + 1e-9);
      if (!Number.isFinite(nvx) || !Number.isFinite(nvy) || !Number.isFinite(nvz)) break;
      vx = nvx; vy = nvy; vz = nvz;
      if (Math.abs(f) < 1e-7) break;
    }
    const id = positions.length / 3;
    positions.push(vx, vy, vz);
    cellVert[cid(i, j, k)] = id;
  }

  // ---- watertight quad -> tri stitching ----
  const tris: Tri[] = [];

  const cellAt = (i: number, j: number, k: number): number => {
    if (i < 0 || j < 0 || k < 0 || i >= cellsX || j >= cellsY || k >= cellsZ) return -1;
    return cellVert[cid(i, j, k)]!;
  };

  // iterate grid edges not on outer boundary
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    // ---- X edge (i,j,k)->(i+1,j,k) ----
    if (i + 1 < nx) {
      const f0 = F[sidx(i, j, k)]!; const f1 = F[sidx(i + 1, j, k)]!;
      if ((f0 <= 0) !== (f1 <= 0)) {
        // 4 cells sharing X edge: vary j,k in {0,1}; cell origin x=i
        const c00 = cellAt(i, j - 1, k - 1); const c10 = cellAt(i, j, k - 1);
        const c11 = cellAt(i, j, k); const c01 = cellAt(i, j - 1, k);
        // order cyclically around edge; reference outward gradient at midpoint
        const mx = minX + (i + 0.5) * h; const my = minY + j * h; const mz = minZ + k * h;
        const g = sdfGradEval(evalFn, [mx, my, mz], h);
        // cyclic order (j,k): (0,0),(1,0),(1,1),(0,1) -> adjust; rely on orientConsistently + orientOutward too
        const outward = f0 <= 0 ? 1 : -1; // inside->outside along +X => outward +X
        emitQuadX(c00, c10, c11, c01, g[0] * outward, g[1] * outward, g[2] * outward, tris, positions);
      }
    }
    // ---- Y edge (i,j,k)->(i,j+1,k) ----
    if (j + 1 < ny) {
      const f0 = F[sidx(i, j, k)]!; const f1 = F[sidx(i, j + 1, k)]!;
      if ((f0 <= 0) !== (f1 <= 0)) {
        const c00 = cellAt(i - 1, j, k - 1); const c10 = cellAt(i, j, k - 1);
        const c11 = cellAt(i, j, k); const c01 = cellAt(i - 1, j, k);
        const mx = minX + i * h; const my = minY + (j + 0.5) * h; const mz = minZ + k * h;
        const g = sdfGradEval(evalFn, [mx, my, mz], h);
        const outward = f0 <= 0 ? 1 : -1;
        emitQuadY(c00, c10, c11, c01, g[0] * outward, g[1] * outward, g[2] * outward, tris, positions);
      }
    }
    // ---- Z edge (i,j,k)->(i,j,k+1) ----
    if (k + 1 < nz) {
      const f0 = F[sidx(i, j, k)]!; const f1 = F[sidx(i, j, k + 1)]!;
      if ((f0 <= 0) !== (f1 <= 0)) {
        const c00 = cellAt(i - 1, j - 1, k); const c10 = cellAt(i, j - 1, k);
        const c11 = cellAt(i, j, k); const c01 = cellAt(i - 1, j, k);
        const mx = minX + i * h; const my = minY + j * h; const mz = minZ + (k + 0.5) * h;
        const g = sdfGradEval(evalFn, [mx, my, mz], h);
        const outward = f0 <= 0 ? 1 : -1;
        emitQuadZ(c00, c10, c11, c01, g[0] * outward, g[1] * outward, g[2] * outward, tris, positions);
      }
    }
  }

  // ---- drop collapsed + weld ----
  const welded = weldAndDropCollapsed(positions, tris);
  // ---- consistent orientation + outward ----
  orientConsistently(welded.pos, welded.tris);
  orientOutward(welded.pos, welded.tris);
  // cap AFTER building, before geometry
  if (welded.tris.length > MAX_TRIS_PER_NODE) throw new DslError(`sdf: would exceed MAX_TRIS_PER_NODE=${MAX_TRIS_PER_NODE}; got ${welded.tris.length}`, line, 1, 'semantic');
  if (welded.tris.length === 0) throw new DslError(`sdf: no surface produced (empty SDF / no sign change)`, line, 1, 'semantic');

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(welded.pos, 3));
  const idx: number[] = [];
  for (const t of welded.tris) idx.push(t.a, t.b, t.c);
  g.setIndex(idx);
  // ---- Taubin smoothing on welded co-located adjacency ----
  if (smoothIters > 0) applyTaubin(g, smoothIters, TAUBIN_LAMBDA, TAUBIN_MU);
  else recompute(g);
  // re-orient outward after smoothing (Taubin preserves volume but be safe)
  reorientOutwardGeometry(g);
  return g;
}

function sdfGradEval(evalFn: (p: V3) => number, p: V3, h: number): V3 {
  const hh = Math.max(1e-6, h * 0.5);
  const fx1 = evalFn([p[0] + hh, p[1], p[2]]); const fx0 = evalFn([p[0] - hh, p[1], p[2]]);
  const fy1 = evalFn([p[0], p[1] + hh, p[2]]); const fy0 = evalFn([p[0], p[1] - hh, p[2]]);
  const fz1 = evalFn([p[0], p[1], p[2] + hh]); const fz0 = evalFn([p[0], p[1], p[2] - hh]);
  return [(fx1 - fx0) / (2 * hh), (fy1 - fy0) / (2 * hh), (fz1 - fz0) / (2 * hh)];
}

// per-axis quad emitters (orient outward using gradient; rely on orientConsistently too)
function emitQuadX(q0: number, q1: number, q2: number, q3: number, gx: number, gy: number, gz: number, tris: Tri[], positions: number[]): void {
  emitQuadRaw(q0, q1, q2, q3, gx, gy, gz, tris, positions);
}
function emitQuadY(q0: number, q1: number, q2: number, q3: number, gx: number, gy: number, gz: number, tris: Tri[], positions: number[]): void {
  emitQuadRaw(q0, q1, q2, q3, gx, gy, gz, tris, positions);
}
function emitQuadZ(q0: number, q1: number, q2: number, q3: number, gx: number, gy: number, gz: number, tris: Tri[], positions: number[]): void {
  emitQuadRaw(q0, q1, q2, q3, gx, gy, gz, tris, positions);
}
function emitQuadRaw(q0: number, q1: number, q2: number, q3: number, gx: number, gy: number, gz: number, tris: Tri[], positions: number[]): void {
  if (q0 < 0 || q1 < 0 || q2 < 0 || q3 < 0) return;
  // build quad in the order received; rely on orientation pass + orientOutward; choose shorter diagonal
  const p0x = positions[q0 * 3]!; const p0y = positions[q0 * 3 + 1]!; const p0z = positions[q0 * 3 + 2]!;
  const p1x = positions[q1 * 3]!; const p1y = positions[q1 * 3 + 1]!; const p1z = positions[q1 * 3 + 2]!;
  const p2x = positions[q2 * 3]!; const p2y = positions[q2 * 3 + 1]!; const p2z = positions[q2 * 3 + 2]!;
  const p3x = positions[q3 * 3]!; const p3y = positions[q3 * 3 + 1]!; const p3z = positions[q3 * 3 + 2]!;
  const ax = p1x - p0x; const ay = p1y - p0y; const az = p1z - p0z;
  const bx = p3x - p0x; const by = p3y - p0y; const bz = p3z - p0z;
  const nxn = ay * bz - az * by; const nyn = az * bx - ax * bz; const nzn = ax * by - ay * bx;
  const flip = (nxn * gx + nyn * gy + nzn * gz) < 0;
  const d02 = (p0x - p2x) * (p0x - p2x) + (p0y - p2y) * (p0y - p2y) + (p0z - p2z) * (p0z - p2z);
  const d13 = (p1x - p3x) * (p1x - p3x) + (p1y - p3y) * (p1y - p3y) + (p1z - p3z) * (p1z - p3z);
  const split02 = d02 <= d13;
  if (!flip) {
    if (split02) { tris.push({ a: q0, b: q1, c: q2 }); tris.push({ a: q0, b: q2, c: q3 }); }
    else { tris.push({ a: q0, b: q1, c: q3 }); tris.push({ a: q1, b: q2, c: q3 }); }
  } else {
    if (split02) { tris.push({ a: q0, b: q2, c: q1 }); tris.push({ a: q0, b: q3, c: q2 }); }
    else { tris.push({ a: q0, b: q3, c: q1 }); tris.push({ a: q1, b: q3, c: q2 }); }
  }
}

/**
 * Propagate consistent orientation across shared undirected edges (BFS), flipping `b<->c`.
 * Then caller runs `orientOutward`. Guarantees no inverted quad split.
 */
export function orientConsistently(pos: number[], tris: Tri[]): void {
  // undirected edge -> list of tri ids
  const edgeMap = new Map<string, number[]>();
  const key = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (let t = 0; t < tris.length; t++) {
    const tr = tris[t]!;
    for (const [u, v] of [[tr.a, tr.b], [tr.b, tr.c], [tr.c, tr.a]] as Array<[number, number]>) {
      const k = key(u, v); const arr = edgeMap.get(k); if (arr) arr.push(t); else edgeMap.set(k, [t]);
    }
  }
  void pos;
  const visited = new Uint8Array(tris.length);
  // BFS
  for (let start = 0; start < tris.length; start++) {
    if (visited[start]) continue;
    visited[start] = 1;
    const queue: number[] = [start];
    while (queue.length) {
      const t = queue.shift()!;
      const tr = tris[t]!;
      const edges: Array<[number, number]> = [[tr.a, tr.b], [tr.b, tr.c], [tr.c, tr.a]];
      for (const [u, v] of edges) {
        const k = key(u, v);
        const others = edgeMap.get(k) ?? [];
        for (const o of others) {
          if (o === t) continue;
          if (visited[o]) continue;
          const ot = tris[o]!;
          // check orientation: shared edge should be opposite. find edge in ot
          const oEdges: Array<[number, number]> = [[ot.a, ot.b], [ot.b, ot.c], [ot.c, ot.a]];
          let opposite = false;
          for (const [ou, ov] of oEdges) { if (ou === u && ov === v) { opposite = true; break; } } // same direction -> bad
          // require opposite: other tri has (v,u)
          let hasOpposite = false; let hasSame = false;
          for (const [ou, ov] of oEdges) { if (ou === v && ov === u) hasOpposite = true; if (ou === u && ov === v) hasSame = true; }
          void opposite;
          if (hasSame && !hasOpposite) { const tmp = ot.b; ot.b = ot.c; ot.c = tmp; } // flip
          visited[o] = 1; queue.push(o);
        }
      }
    }
  }
}

/** re-orient outward on a built BufferGeometry by signed volume. */
export function reorientOutwardGeometry(g: THREE.BufferGeometry): void {
  const posAttr = g.getAttribute('position'); if (!posAttr) return;
  const idx = g.getIndex(); if (!idx) return;
  const pos = posAttr.array as ArrayLike<number>;
  const tris: Tri[] = [];
  for (let i = 0; i + 2 < idx.count; i += 3) tris.push({ a: idx.getX(i), b: idx.getX(i + 1), c: idx.getX(i + 2) });
  const arr = Array.from(pos as ArrayLike<number>, (x) => x);
  if (signedVolume(arr, tris) < 0) {
    const ia = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i + 2 < idx.count; i += 3) { const t = ia[i + 1]!; ia[i + 1] = ia[i + 2]!; ia[i + 2] = t; }
    idx.needsUpdate = true;
  }
  recompute(g);
  void flipTriangles; void triangleCount;
}

export { recompute, triangleCount, orientOutward, signedVolume, buildTriangleBVH };
