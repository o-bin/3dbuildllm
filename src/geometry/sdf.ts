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
/** B3D v5.6e: safe sample budget used by `resolution:auto` (hard cap still MAX_SDF_VOXELS). */
export const SDF_AUTO_VOXEL_BUDGET = 360_000;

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
  | { readonly op: 'transform'; readonly m: THREE.Matrix4; readonly inv: THREE.Matrix4; readonly scaleMin: number; readonly child: SdfNode }
  // ---- B3D v5.6e combinators ----
  /** `sdf_mirror`: `smin(child(p), child(reflect(p, axis)), k)`. */
  | { readonly op: 'mirror'; readonly axis: Axis; readonly k: number; readonly child: SdfNode }
  /** `sdf_shell`: `abs(child(p)) - thickness`. */
  | { readonly op: 'shell'; readonly thickness: number; readonly child: SdfNode }
  /** `sdf_round`: `child(p) - radius`. */
  | { readonly op: 'round'; readonly radius: number; readonly child: SdfNode }
  /** `sdf_offset`: `child(p) - amount`. */
  | { readonly op: 'offset'; readonly amount: number; readonly child: SdfNode };

export type SdfPrimKind =
  | 'sd_sphere' | 'sd_ellipsoid' | 'sd_box' | 'sd_capsule' | 'sd_torus'
  | 'sd_cone' | 'sd_plane' | 'sd_chain' | 'sd_mesh'
  | 'sd_curve';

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
    // ---- B3D v5.6e combinators ----
    case 'mirror': {
      const d0 = sdfEval(node.child, p);
      const m = reflectAxis(p, node.axis);
      return smin(d0, sdfEval(node.child, m), node.k);
    }
    case 'shell': return Math.abs(sdfEval(node.child, p)) - node.thickness;
    case 'round': return sdfEval(node.child, p) - node.radius;
    case 'offset': return sdfEval(node.child, p) - node.amount;
  }
}

/** reflect point across `axis=0`. */
function reflectAxis(p: V3, axis: Axis): V3 {
  if (axis === 'x') return [-p[0], p[1], p[2]];
  if (axis === 'y') return [p[0], -p[1], p[2]];
  return [p[0], p[1], -p[2]];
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
function intersectAB(a: SdfAABB, b: SdfAABB): SdfAABB {
  return { min: [Math.max(a.min[0], b.min[0]), Math.max(a.min[1], b.min[1]), Math.max(a.min[2], b.min[2])], max: [Math.min(a.max[0], b.max[0]), Math.min(a.max[1], b.max[1]), Math.min(a.max[2], b.max[2])] };
}
function aabbIsEmpty(a: SdfAABB): boolean {
  return a.min[0] > a.max[0] || a.min[1] > a.max[1] || a.min[2] > a.max[2];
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
    case 'subtract': {
      // bounds from base child only
      const first = node.children[0]; return first ? sdfAABB(first) : null;
    }
    case 'intersect': {
      // intersect the AABBs of every bounded child; unbounded planes are ignored.
      let acc: SdfAABB | null = null;
      for (const c of node.children) {
        const b = sdfAABB(c);
        if (!b) continue;
        acc = acc ? intersectAB(acc, b) : b;
      }
      if (!acc || aabbIsEmpty(acc)) return null;
      return expand(acc, node.k > 0 ? node.k : 0);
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
    // ---- B3D v5.6e combinators ----
    case 'mirror': {
      const b = sdfAABB(node.child); if (!b) return null;
      const childAabb = expand(unionAB({ min: b.min, max: b.max }, mirrorAabb(b, node.axis)), node.k > 0 ? node.k : 0);
      return childAabb;
    }
    case 'shell': { const b = sdfAABB(node.child); return b ? expand(b, node.thickness) : null; }
    case 'round': { const b = sdfAABB(node.child); return b ? expand(b, Math.max(0, node.radius)) : null; }
    case 'offset': { const b = sdfAABB(node.child); return b ? expand(b, Math.max(0, node.amount)) : null; }
  }
}

/** mirror an AABB across `axis=0`. */
function mirrorAabb(b: SdfAABB, axis: Axis): SdfAABB {
  const min: [number, number, number] = [b.min[0], b.min[1], b.min[2]];
  const max: [number, number, number] = [b.max[0], b.max[1], b.max[2]];
  if (axis === 'x') { const t = min[0]; min[0] = -max[0]; max[0] = -t; }
  else if (axis === 'y') { const t = min[1]; min[1] = -max[1]; max[1] = -t; }
  else { const t = min[2]; min[2] = -max[2]; max[2] = -t; }
  return { min, max };
}

/** max smooth `k` in tree (for padding). */
export function sdfMaxSmoothK(node: SdfNode): number {
  switch (node.op) {
    case 'union': case 'subtract': case 'intersect': {
      let m = node.k; for (const c of node.children) m = Math.max(m, sdfMaxSmoothK(c)); return m;
    }
    case 'mirror': return Math.max(node.k, sdfMaxSmoothK(node.child));
    case 'shell': case 'round': case 'offset': return sdfMaxSmoothK(node.child);
    case 'displace': return sdfMaxSmoothK(node.child);
    case 'transform': return sdfMaxSmoothK(node.child);
    default: return 0;
  }
}

/**
 * B3D v5.6e: cumulative smooth-blend margin across nested CSG levels.
 * `node.k + max(child margins)` for combinators; transform margins scale to world units.
 */
export function sdfTotalSmoothMargin(node: SdfNode): number {
  switch (node.op) {
    case 'union': case 'subtract': case 'intersect': {
      let m = 0;
      for (const c of node.children) m = Math.max(m, sdfTotalSmoothMargin(c));
      return node.k + m;
    }
    case 'mirror': return node.k + sdfTotalSmoothMargin(node.child);
    case 'displace': return sdfTotalSmoothMargin(node.child);
    case 'transform': return sdfTotalSmoothMargin(node.child) * Math.abs(node.scaleMin);
    default: return 0;
  }
}

/** B3D v5.6e: true when the tree contains an unbounded `sd_plane` cutter. */
export function sdfHasPlane(node: SdfNode): boolean {
  switch (node.op) {
    case 'plane': return true;
    case 'union': case 'subtract': case 'intersect':
      for (const c of node.children) if (sdfHasPlane(c)) return true;
      return false;
    case 'mirror': case 'shell': case 'round': case 'offset': return sdfHasPlane(node.child);
    case 'displace': case 'transform': return sdfHasPlane(node.child);
    default: return false;
  }
}

function minPositive(values: number[]): number | null {
  let best = Infinity;
  for (const x of values) { const a = Math.abs(x); if (a > 0 && Number.isFinite(a) && a < best) best = a; }
  return best === Infinity ? null : best;
}

/** B3D v5.6e: smallest positive primitive feature radius / half-dimension, or null. */
export function sdfMinFeatureRadius(node: SdfNode): number | null {
  switch (node.op) {
    case 'sphere': return minPositive([node.radius]);
    case 'ellipsoid': return minPositive([node.radii[0], node.radii[1], node.radii[2]]);
    case 'box': return minPositive([node.size[0], node.size[1], node.size[2]]);
    case 'capsule': return minPositive([node.radius, node.radiusB]);
    case 'torus': return minPositive([node.minor]);
    case 'cone': return minPositive([node.rA, node.rB]);
    case 'chain': return minPositive(node.radii);
    case 'plane': case 'mesh': return null;
    case 'union': case 'subtract': case 'intersect': {
      let best: number | null = null;
      for (const c of node.children) {
        const v = sdfMinFeatureRadius(c);
        if (v !== null && (best === null || v < best)) best = v;
      }
      return best;
    }
    case 'displace': return sdfMinFeatureRadius(node.child);
    // sdf_mirror: delegate to child
    case 'mirror': return sdfMinFeatureRadius(node.child);
    // sdf_round / sdf_offset: delegate to child (conservative)
    case 'round': case 'offset': return sdfMinFeatureRadius(node.child);
    // sdf_shell: min(child, thickness)
    case 'shell': {
      const childMin = sdfMinFeatureRadius(node.child);
      const t = Math.abs(node.thickness);
      return childMin === null ? (t > 0 ? t : null) : Math.min(childMin, t);
    }
    case 'transform': {
      const v = sdfMinFeatureRadius(node.child);
      return v === null ? null : v * Math.abs(node.scaleMin);
    }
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
  /** B3D v5.6e: `'auto'` picks the finest voxel size under SDF_AUTO_VOXEL_BUDGET. */
  resolutionMode?: 'auto';
  voxelSize?: number;
  padding?: number;
  bounds?: { min: V3; max: V3 };
  smoothIters?: number;
  smoothK?: number;
  maxSdfVoxels?: number;
  line?: number;
}

export interface SdfGridDims {
  pad: number;
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
  nx: number; ny: number; nz: number;
  totalSamples: number;
}

/**
 * B3D v5.6e: single source of truth for padded grid dimensions. Used by both the
 * `resolution:auto` search and the final allocation so `Math.ceil` cannot drift.
 */
export function computeGridDims(bounds: SdfAABB, h: number, paddingOpt: number | undefined, smoothK: number): SdfGridDims {
  const pad = paddingOpt !== undefined ? paddingOpt : (2 * h + smoothK);
  const minX = bounds.min[0] - pad; const minY = bounds.min[1] - pad; const minZ = bounds.min[2] - pad;
  const maxX = bounds.max[0] + pad; const maxY = bounds.max[1] + pad; const maxZ = bounds.max[2] + pad;
  const nx = Math.max(1, Math.ceil((maxX - minX) / h)) + 1;
  const ny = Math.max(1, Math.ceil((maxY - minY) / h)) + 1;
  const nz = Math.max(1, Math.ceil((maxZ - minZ) / h)) + 1;
  return { pad, minX, minY, minZ, maxX, maxY, maxZ, nx, ny, nz, totalSamples: nx * ny * nz };
}

export interface SurfaceNetsReport {
  geometry: THREE.BufferGeometry;
  clippedFaces: string[];
  componentCount: number;
  voxelSize: number;
}

/**
 * Dual Surface Nets isosurface extraction with diagnostics.
 * `evalFn` sampled on a padded uniform grid; output watertight outward-oriented indexed BufferGeometry.
 * B3D v5.6e: stable cell-constrained Newton, boundary clipping repair, per-component orientation.
 */
export function extractSurfaceNetsWithReport(evalFn: (p: V3) => number, aabbIn: SdfAABB | null, opts: SurfaceNetsOpts, line = 0): SurfaceNetsReport {
  const smoothIters = Math.max(0, Math.floor(opts.smoothIters ?? SDF_SMOOTH_ITERS));
  const maxVoxels = opts.maxSdfVoxels ?? MAX_SDF_VOXELS;
  const smoothK = opts.smoothK ?? 0;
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
  } else if (opts.resolutionMode === 'auto') {
    const autoBudget = Math.min(maxVoxels, SDF_AUTO_VOXEL_BUDGET);
    let lo = Math.max(1e-6, maxSpan / autoBudget);
    let hi = Math.max(maxSpan, lo);
    let guard = 0;
    while (computeGridDims(bounds, hi, opts.padding, smoothK).totalSamples > autoBudget && guard < 80) { hi *= 2; guard++; }
    // Find the smallest feasible h (finest grid under the budget) by geometric bisection.
    for (let iter = 0; iter < 80; iter++) {
      const mid = Math.sqrt(lo * hi);
      if (computeGridDims(bounds, mid, opts.padding, smoothK).totalSamples <= autoBudget) hi = mid; else lo = mid;
    }
    h = hi;
  } else {
    const res = Math.max(1, Math.floor(opts.resolution ?? SDF_DEFAULT_RESOLUTION));
    h = maxSpan / res;
  }
  if (!Number.isFinite(h) || h <= 0) throw new DslError(`sdf: invalid voxelSize`, line, 1, 'semantic');
  const dims = computeGridDims(bounds, h, opts.padding, smoothK);
  const { minX, minY, minZ, nx, ny, nz, totalSamples } = dims;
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

  // ---- B3D v5.6e: detect negative samples on outer faces, then seal them ----
  const clippedSet = new Set<string>();
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
    if (F[sidx(0, j, k)]! <= 0) clippedSet.add('-X');
    if (F[sidx(nx - 1, j, k)]! <= 0) clippedSet.add('+X');
  }
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    if (F[sidx(i, 0, k)]! <= 0) clippedSet.add('-Y');
    if (F[sidx(i, ny - 1, k)]! <= 0) clippedSet.add('+Y');
  }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (F[sidx(i, j, 0)]! <= 0) clippedSet.add('-Z');
    if (F[sidx(i, j, nz - 1)]! <= 0) clippedSet.add('+Z');
  }
  const FACE_ORDER = ['-X', '+X', '-Y', '+Y', '-Z', '+Z'];
  const clippedFaces = FACE_ORDER.filter((f) => clippedSet.has(f));
  if (clippedSet.has('-X')) for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) F[sidx(0, j, k)] = 1e-4;
  if (clippedSet.has('+X')) for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) F[sidx(nx - 1, j, k)] = 1e-4;
  if (clippedSet.has('-Y')) for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) F[sidx(i, 0, k)] = 1e-4;
  if (clippedSet.has('+Y')) for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) F[sidx(i, ny - 1, k)] = 1e-4;
  if (clippedSet.has('-Z')) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) F[sidx(i, j, 0)] = 1e-4;
  if (clippedSet.has('+Z')) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) F[sidx(i, j, nz - 1)] = 1e-4;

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
    // (3) stable, cell-constrained Newton projection with monotonic acceptance
    const cellMinX = minX + i * h; const cellMaxX = minX + (i + 1) * h;
    const cellMinY = minY + j * h; const cellMaxY = minY + (j + 1) * h;
    const cellMinZ = minZ + k * h; const cellMaxZ = minZ + (k + 1) * h;
    for (let step = 0; step < 2; step++) {
      const p: V3 = [vx, vy, vz];
      const f = evalFn(p);
      if (!Number.isFinite(f)) break;
      const g = sdfGradEval(evalFn, p, h);
      const glen = Math.sqrt(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]);
      if (!(glen >= 1e-3)) break; // weak/zero gradient: keep averaged crossing
      const stepLen = clamp(f / glen, -0.35 * h, 0.35 * h);
      const nvx = clamp(vx - (stepLen * g[0]) / glen, cellMinX, cellMaxX);
      const nvy = clamp(vy - (stepLen * g[1]) / glen, cellMinY, cellMaxY);
      const nvz = clamp(vz - (stepLen * g[2]) / glen, cellMinZ, cellMaxZ);
      if (!Number.isFinite(nvx) || !Number.isFinite(nvy) || !Number.isFinite(nvz)) break;
      const fNew = evalFn([nvx, nvy, nvz]);
      if (!Number.isFinite(fNew) || Math.abs(fNew) > Math.abs(f) + 1e-7) break;
      vx = nvx; vy = nvy; vz = nvz;
      if (Math.abs(fNew) < 1e-7) break;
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
  // ---- consistent orientation + per-component outward ----
  orientConsistently(welded.pos, welded.tris);
  const componentCount = orientComponentsOutward(welded.pos, welded.tris);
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
  // re-orient each component outward after smoothing (Taubin preserves volume but be safe)
  reorientOutwardGeometry(g);
  return { geometry: g, clippedFaces, componentCount, voxelSize: h };
}

/** Backward-compatible wrapper: returns only the geometry. */
export function extractSurfaceNets(evalFn: (p: V3) => number, aabbIn: SdfAABB | null, opts: SurfaceNetsOpts, line = 0): THREE.BufferGeometry {
  return extractSurfaceNetsWithReport(evalFn, aabbIn, opts, line).geometry;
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
  // B3D v5.6e: prefer the shorter diagonal, but avoid a nearly degenerate split when the other is better.
  const areaSq = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): number => {
    const ux = bx - ax; const uy = by - ay; const uz = bz - az;
    const vx2 = cx - ax; const vy2 = cy - ay; const vz2 = cz - az;
    const nx2 = uy * vz2 - uz * vy2; const ny2 = uz * vx2 - ux * vz2; const nz2 = ux * vy2 - uy * vx2;
    return (nx2 * nx2 + ny2 * ny2 + nz2 * nz2) / 4;
  };
  const min02 = Math.min(areaSq(p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z), areaSq(p0x, p0y, p0z, p2x, p2y, p2z, p3x, p3y, p3z));
  const min13 = Math.min(areaSq(p0x, p0y, p0z, p1x, p1y, p1z, p3x, p3y, p3z), areaSq(p1x, p1y, p1z, p2x, p2y, p2z, p3x, p3y, p3z));
  let split02 = d02 <= d13;
  if (split02 && min02 < 1e-16 && min13 > min02) split02 = false;
  else if (!split02 && min13 < 1e-16 && min02 > min13) split02 = true;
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
 * B3D v5.6e: propagates ONLY across manifold edges (`others.length === 2`); pinch edges
 * shared by 3+ triangles are never used for winding propagation.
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
  // BFS across manifold edges only.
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
        if (others.length !== 2) continue; // never propagate across a pinch/non-manifold edge
        const o = others[0] === t ? others[1]! : others[0]!;
        if (o === t || visited[o]) continue;
        const ot = tris[o]!;
        const oEdges: Array<[number, number]> = [[ot.a, ot.b], [ot.b, ot.c], [ot.c, ot.a]];
        let hasOpposite = false; let hasSame = false;
        for (const [ou, ov] of oEdges) { if (ou === v && ov === u) hasOpposite = true; if (ou === u && ov === v) hasSame = true; }
        if (hasSame && !hasOpposite) { const tmp = ot.b; ot.b = ot.c; ot.c = tmp; } // flip
        visited[o] = 1; queue.push(o);
      }
    }
  }
}

/** B3D v5.6e: orient every edge-connected triangle island outward independently; returns island count. */
export function orientComponentsOutward(pos: ArrayLike<number>, tris: Tri[]): number {
  if (tris.length === 0) return 0;
  const edgeMap = new Map<string, number[]>();
  const key = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (let t = 0; t < tris.length; t++) {
    const tr = tris[t]!;
    for (const [u, v] of [[tr.a, tr.b], [tr.b, tr.c], [tr.c, tr.a]] as Array<[number, number]>) {
      const k = key(u, v); const arr = edgeMap.get(k); if (arr) arr.push(t); else edgeMap.set(k, [t]);
    }
  }
  const visited = new Uint8Array(tris.length);
  let components = 0;
  for (let start = 0; start < tris.length; start++) {
    if (visited[start]) continue;
    components++;
    visited[start] = 1;
    const comp: number[] = [start];
    const queue: number[] = [start];
    while (queue.length) {
      const t = queue.shift()!;
      const tr = tris[t]!;
      for (const [u, v] of [[tr.a, tr.b], [tr.b, tr.c], [tr.c, tr.a]] as Array<[number, number]>) {
        const others = edgeMap.get(key(u, v)) ?? [];
        for (const o of others) { if (!visited[o]) { visited[o] = 1; comp.push(o); queue.push(o); } }
      }
    }
    let volume = 0;
    for (const ti of comp) {
      const t = tris[ti]!;
      const ax = pos[t.a * 3]!; const ay = pos[t.a * 3 + 1]!; const az = pos[t.a * 3 + 2]!;
      const bx = pos[t.b * 3]!; const by = pos[t.b * 3 + 1]!; const bz = pos[t.b * 3 + 2]!;
      const cx = pos[t.c * 3]!; const cy = pos[t.c * 3 + 1]!; const cz = pos[t.c * 3 + 2]!;
      volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    }
    if (volume < 0) { for (const ti of comp) { const t = tris[ti]!; const tmp = t.b; t.b = t.c; t.c = tmp; } }
  }
  return components;
}

/** re-orient every connected component outward on a built BufferGeometry. */
export function reorientOutwardGeometry(g: THREE.BufferGeometry): void {
  const posAttr = g.getAttribute('position'); if (!posAttr) return;
  const idx = g.getIndex(); if (!idx) return;
  const pos = posAttr.array as ArrayLike<number>;
  const tris: Tri[] = [];
  for (let i = 0; i + 2 < idx.count; i += 3) tris.push({ a: idx.getX(i), b: idx.getX(i + 1), c: idx.getX(i + 2) });
  const arr = Array.from(pos as ArrayLike<number>, (x) => x);
  orientComponentsOutward(arr, tris);
  for (let i = 0; i + 2 < idx.count; i += 3) {
    const t = tris[i / 3]!;
    idx.setX(i, t.a); idx.setX(i + 1, t.b); idx.setX(i + 2, t.c);
  }
  idx.needsUpdate = true;
  recompute(g);
  void flipTriangles; void triangleCount;
}

export { recompute, triangleCount, orientOutward, signedVolume, buildTriangleBVH };
