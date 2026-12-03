/**
 * B3D v4 pure geometric queries on world-space triangles (no Three.js renderer needed).
 * Used by the Phase-3 coherence verifiers. Deterministic.
 */
import * as THREE from 'three';
import type { SceneNode } from '../dsl/interpreter';
export { triangleCount } from './modifiers';

export interface WorldTri { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; }

/** B3D v4 quantization for watertight topology (1e-5). */
export const EDGE_QUANT = 1e-5;
/** Degenerate triangle area threshold. */
export const DEGENERATE_AREA = 1e-10;

// ---------------- triangle extraction ----------------

function forEachLocalTriangle(g: THREE.BufferGeometry, cb: (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => void): void {
  const idx = g.getIndex();
  const pos = g.getAttribute('position');
  const count = pos ? pos.count : 0;
  if (!pos) return;
  const at = (i: number): THREE.Vector3 => new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i));
  if (idx) {
    for (let i = 0; i + 2 < idx.count; i += 3) cb(at(idx.getX(i)), at(idx.getX(i + 1)), at(idx.getX(i + 2)));
  } else {
    for (let i = 0; i + 2 < count; i += 3) cb(at(i), at(i + 1), at(i + 2));
  }
}

export function meshHasNonFinite(g: THREE.BufferGeometry): boolean {
  const pos = g.getAttribute('position');
  if (!pos) return true;
  const arr = pos.array as ArrayLike<number>;
  for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) return true;
  return false;
}

/** Collect all mesh leaves in a subtree. */
export function collectMeshes(root: SceneNode, out: SceneNode[] = []): SceneNode[] {
  if (root.kind === 'mesh') { out.push(root); return out; }
  for (const c of root.children) collectMeshes(c, out);
  return out;
}

/** World-space triangles of a mesh given its world matrix. */
export function meshWorldTriangles(mesh: SceneNode, worldMatrix: THREE.Matrix4): WorldTri[] {
  const tris: WorldTri[] = [];
  if (mesh.kind !== 'mesh') return tris;
  forEachLocalTriangle(mesh.geometry, (a, b, c) => {
    tris.push({ a: a.clone().applyMatrix4(worldMatrix), b: b.clone().applyMatrix4(worldMatrix), c: c.clone().applyMatrix4(worldMatrix) });
  });
  return tris;
}

// ---------------- small vector math ----------------

const sub = (a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 => a.clone().sub(b);
const dot = (a: THREE.Vector3, b: THREE.Vector3): number => a.dot(b);
const cross = (a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 => a.clone().cross(b);

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

function triArea(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  return 0.5 * cross(sub(b, a), sub(c, a)).length();
}

function qKey(p: THREE.Vector3): string {
  return `${Math.round(p.x / EDGE_QUANT)},${Math.round(p.y / EDGE_QUANT)},${Math.round(p.z / EDGE_QUANT)}`;
}

// ---------------- manifold (B3D v4 verify_manifold) ----------------

export interface ManifoldReport {
  ok: boolean;
  issues: string[];
  validTris: number;
  collapsedTris: number;
  signedVolume: number;
  nonFinite: boolean;
  /** B3D v5.6e spatial diagnostics (optional; keeps existing fields intact). */
  openEdges?: number;
  nonManifoldEdges?: number;
  degenerateTris?: number;
  componentCount?: number;
  /** world-space centroid of located defects; `undefined` when `ok` or no locatable defect. */
  defectCenter?: THREE.Vector3;
  /** world-space AABB around located defects; `undefined` when `ok` or no locatable defect. */
  defectBBox?: AABB;
}

/**
 * Closed-watertight + no-NaN + no-degenerate + positive-signed-volume check on a mesh.
 * Collapsed pole triangles (quantized `p0==p1 || p1==p2 || p2==p0`, e.g. Three.js LatheGeometry/SphereGeometry
 * pole caps) are skipped before counting undirected edges + degenerate checks. Reject if 0 valid triangles.
 */
export function manifoldReport(mesh: SceneNode, worldMatrix: THREE.Matrix4): ManifoldReport {
  const issues: string[] = [];
  let validTris = 0; let collapsedTris = 0; let signedVolume = 0;
  let degenerateTris = 0;
  const nonFinite = mesh.kind === 'mesh' ? meshHasNonFinite(mesh.geometry) : true;
  if (nonFinite) issues.push('non-finite (NaN/Infinity) vertex positions');

  // B3D v5.6e spatial defects (world-space); collapsed poles are NOT defects
  const defectPoints: THREE.Vector3[] = [];
  const addDefect = (p: THREE.Vector3): void => { defectPoints.push(p.clone()); };
  const edgeCount = new Map<string, number>();
  const edgePos = new Map<string, [THREE.Vector3, THREE.Vector3]>();
  const triKeys: Array<[string, string, string]> = [];

  if (mesh.kind === 'mesh' && !nonFinite) {
    const wm = worldMatrix;
    const pos = mesh.geometry.getAttribute('position');
    const idx = mesh.geometry.getIndex();
    const count = pos ? pos.count : 0;
    const idxAt = (i: number): number => (idx ? idx.getX(i) : i);
    const N = idx ? idx.count : count;

    // local degenerate check (raw local triangles) — but only count distinct-vertex triangles
    // we check both local + world area on non-collapsed triangles.
    const localTri = (i: number): THREE.Vector3 => { const p = pos!; return new THREE.Vector3(p.getX(i), p.getY(i), p.getZ(i)); };

    for (let i = 0; i + 2 < N; i += 3) {
      const ia = idxAt(i); const ib = idxAt(i + 1); const ic = idxAt(i + 2);
      const la = localTri(ia); const lb = localTri(ib); const lc = localTri(ic);
      // world-space verts for quantization + volume
      const wa = la.clone().applyMatrix4(wm); const wb = lb.clone().applyMatrix4(wm); const wc = lc.clone().applyMatrix4(wm);
      // skip collapsed pole triangles: quantized vertex positions not 3 distinct points
      const ka = qKey(wa); const kb = qKey(wb); const kc = qKey(wc);
      if (ka === kb || kb === kc || kc === ka) { collapsedTris++; continue; }
      // also skip locally-collapsed (same raw index / exact same local position)
      const kla = qKey(la); const klb = qKey(lb); const klc = qKey(lc);
      if (kla === klb || klb === klc || klc === kla) { collapsedTris++; continue; }

      validTris++;

      // degenerate area < 1e-10 on distinct-vertex triangles (local + world)
      const localArea = triArea(la, lb, lc);
      const worldArea = triArea(wa, wb, wc);
      if (localArea < DEGENERATE_AREA || worldArea < DEGENERATE_AREA) {
        issues.push(`degenerate triangle (area ${Math.min(localArea, worldArea).toExponential(3)} < ${DEGENERATE_AREA})`);
        degenerateTris++;
        addDefect(triCenter3(wa, wb, wc)); // distinct-vertex degenerate (not a collapsed pole)
      }

      // signed tetrahedron volume contribution
      signedVolume += dot(wa, cross(wb, wc)) / 6;

      // undirected edge counting (1e-5 quantized positions)
      const edges: Array<[string, string, THREE.Vector3, THREE.Vector3]> = [
        [ka, kb, wa, wb], [kb, kc, wb, wc], [kc, ka, wc, wa],
      ];
      for (const [e0, e1, p0, p1] of edges) {
        const k = e0 < e1 ? `${e0}|${e1}` : `${e1}|${e0}`;
        edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
        if (!edgePos.has(k)) edgePos.set(k, [p0.clone(), p1.clone()]);
      }
      triKeys.push([ka, kb, kc]);
    }
  }

  if (validTris === 0) issues.push('no valid triangles');
  let badEdges = 0; let openEdges = 0; let nonManifoldEdges = 0;
  for (const n of edgeCount.values()) if (n !== 2) badEdges++;
  // deterministic defect order: scan edges in insertion order
  for (const [k, n] of edgeCount) {
    if (n === 1) { openEdges++; const e = edgePos.get(k); if (e) addDefect(midpoint(e[0], e[1])); }
    else if (n > 2) { nonManifoldEdges++; const e = edgePos.get(k); if (e) addDefect(midpoint(e[0], e[1])); }
  }
  if (badEdges > 0) issues.push(`not watertight: ${badEdges} undirected edge(s) not shared by exactly 2 faces`);
  if (validTris > 0 && !(signedVolume > 0)) issues.push(`non-positive signed volume (V=${signedVolume.toExponential(3)}; inside-out / inverted winding)`);

  // de-duplicate repeated issue strings (keep counts concise)
  const seen = new Set<string>(); const uniq: string[] = [];
  for (const s of issues) { if (!seen.has(s)) { seen.add(s); uniq.push(s); } }

  const componentCount = countComponents(triKeys);
  const ok = uniq.length === 0;
  const result: ManifoldReport = { ok, issues: uniq, validTris, collapsedTris, signedVolume, nonFinite, openEdges, nonManifoldEdges, degenerateTris, componentCount };
  // only expose defect location when something is actually wrong; collapsed poles never count
  if (!ok && defectPoints.length > 0) {
    const center = new THREE.Vector3();
    const bbMin = new THREE.Vector3(Infinity, Infinity, Infinity); const bbMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    for (const p of defectPoints) { center.add(p); bbMin.min(p); bbMax.max(p); }
    center.multiplyScalar(1 / defectPoints.length);
    result.defectCenter = center;
    result.defectBBox = { min: bbMin, max: bbMax };
  }
  return result;
}

function triCenter3(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 { return new THREE.Vector3((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3); }
function midpoint(a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 { return new THREE.Vector3((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2); }

/** edge-connected triangle component count over quantized triangle key triples. */
function countComponents(triKeys: Array<[string, string, string]>): number {
  const n = triKeys.length; if (n === 0) return 0;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; } return x; };
  const union = (a: number, b: number): void => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[ra] = rb; };
  const edgeToTri = new Map<string, number>();
  const key = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (let t = 0; t < n; t++) {
    const [ka, kb, kc] = triKeys[t]!;
    for (const k of [key(ka, kb), key(kb, kc), key(kc, ka)]) { const prev = edgeToTri.get(k); if (prev !== undefined) union(prev, t); else edgeToTri.set(k, t); }
  }
  const roots = new Set<number>(); for (let t = 0; t < n; t++) roots.add(find(t)); return roots.size;
}

// ---------------- triangle/triangle (B3D v4 verify_mesh_apart / verify_inside) ----------------

/** squared distance from point `p` to segment `a-b`. */
export function pointSegDistSq(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const ab = sub(b, a); const ap = sub(p, a);
  const lenSq = dot(ab, ab);
  let t = lenSq > 0 ? dot(ap, ab) / lenSq : 0;
  t = clamp01(t);
  const closest = a.clone().add(ab.multiplyScalar(t));
  return p.distanceToSquared(closest);
}

/** squared distance from point `p` to triangle `t`. */
export function pointTriDistSq(p: THREE.Vector3, t: WorldTri): number {
  const { a, b, c } = t;
  const ab = sub(b, a); const ac = sub(c, a); const ap = sub(p, a);
  const n = cross(ab, ac); const nLenSq = dot(n, n);
  // project onto plane, check inside via barycentric
  if (nLenSq > 1e-20) {
    const distPlaneSq = (dot(ap, n.clone().normalize())) ** 2;
    // closest point on triangle:
    const cp = closestPointOnTriangle(p, t);
    void distPlaneSq;
    return p.distanceToSquared(cp);
  }
  // degenerate triangle -> closest edge/vertex
  return Math.min(pointSegDistSq(p, a, b), pointSegDistSq(p, b, c), pointSegDistSq(p, c, a));
}

/** closest point on triangle to `p`. */
export function closestPointOnTriangle(p: THREE.Vector3, t: WorldTri): THREE.Vector3 {
  // Ericson Real-Time Collision Detection
  const { a, b, c } = t;
  const ab = sub(b, a); const ac = sub(c, a); const ap = sub(p, a);
  const d1 = dot(ab, ap); const d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a.clone();
  const bp = sub(p, b);
  const d3 = dot(ab, bp); const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b.clone();
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return a.clone().add(ab.clone().multiplyScalar(v)); }
  const cp = sub(p, c);
  const d5 = dot(ab, cp); const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c.clone();
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return a.clone().add(ac.clone().multiplyScalar(w)); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return b.clone().add(c.clone().sub(b).multiplyScalar(w)); }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom; const w = vc * denom;
  return a.clone().add(ab.clone().multiplyScalar(v)).add(ac.clone().multiplyScalar(w));
}

/** squared distance between two segments. */
export function segSegDistSq(p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3): number {
  const d1x = q1.x - p1.x; const d1y = q1.y - p1.y; const d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x; const d2y = q2.y - p2.y; const d2z = q2.z - p2.z;
  const rx = p1.x - p2.x; const ry = p1.y - p2.y; const rz = p1.z - p2.z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z; const e = d2x * d2x + d2y * d2y + d2z * d2z; const f = d2x * rx + d2y * ry + d2z * rz;
  const EPS = 1e-12; let s: number; let t: number;
  if (a <= EPS && e <= EPS) { const dx = rx, dy = ry, dz = rz; return dx * dx + dy * dy + dz * dz; }
  if (a <= EPS) { s = 0; t = f / e; t = t < 0 ? 0 : t > 1 ? 1 : t; }
  else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= EPS) { t = 0; s = -c / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
    else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z; const denom = a * e - b * b;
      s = denom !== 0 ? ((b * f - c * e) / denom) : 0; s = s < 0 ? 0 : s > 1 ? 1 : s;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = -c / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
      else if (t > 1) { t = 1; s = (b - c) / a; s = s < 0 ? 0 : s > 1 ? 1 : s; }
    }
  }
  const c1x = p1.x + d1x * s; const c1y = p1.y + d1y * s; const c1z = p1.z + d1z * s;
  const c2x = p2.x + d2x * t; const c2y = p2.y + d2y * t; const c2z = p2.z + d2z * t;
  const dx = c1x - c2x; const dy = c1y - c2y; const dz = c1z - c2z; return dx * dx + dy * dy + dz * dz;
}

// ---- triangle-triangle intersection (Möller) ----

function orient(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  return dot(sub(p, a), cross(sub(b, a), sub(c, a)));
}

function segTriIntersect(p: THREE.Vector3, q: THREE.Vector3, t: WorldTri): boolean {
  const { a, b, c } = t;
  const n = cross(sub(b, a), sub(c, a)); const nLenSq = dot(n, n);
  if (nLenSq < 1e-20) return false;
  const dir = sub(q, p); const denom = dot(n, dir);
  if (Math.abs(denom) < 1e-12) {
    // parallel: check endpoints on plane inside tri
    return pointOnTri(p, t, n) || pointOnTri(q, t, n);
  }
  const tt = dot(n, sub(a, p)) / denom;
  if (tt < -1e-9 || tt > 1 + 1e-9) return false;
  const hit = p.clone().add(dir.clone().multiplyScalar(tt));
  return pointInTri(hit, t, n);
}

function pointOnTri(p: THREE.Vector3, t: WorldTri, n: THREE.Vector3): boolean {
  const d = dot(n.clone().normalize(), sub(p, t.a));
  if (Math.abs(d) > 1e-6) return false;
  return pointInTri(p, t, n);
}

function pointInTri(p: THREE.Vector3, t: WorldTri, n: THREE.Vector3): boolean {
  const { a, b, c } = t;
  const nLen = Math.sqrt(dot(n, n));
  const nu = n.clone().multiplyScalar(1 / nLen);
  // barycentric via projecting out dominant axis
  const ax = Math.abs(nu.x); const ay = Math.abs(nu.y); const az = Math.abs(nu.z);
  let drop = 0; if (ax >= ay && ax >= az) drop = 0; else if (ay >= az) drop = 1; else drop = 2;
  const p2 = dropVec(p, drop); const a2 = dropVec(a, drop); const b2 = dropVec(b, drop); const c2 = dropVec(c, drop);
  const d = (b2.y - c2.y) * (a2.x - c2.x) + (c2.x - b2.x) * (a2.y - c2.y);
  if (Math.abs(d) < 1e-20) return false;
  const u = ((b2.y - c2.y) * (p2.x - c2.x) + (c2.x - b2.x) * (p2.y - c2.y)) / d;
  const v = ((c2.y - a2.y) * (p2.x - c2.x) + (a2.x - c2.x) * (p2.y - c2.y)) / d;
  const w = 1 - u - v;
  const E = 1e-9;
  return u >= -E && v >= -E && w >= -E;
}
function dropVec(v: THREE.Vector3, drop: number): THREE.Vector2 {
  if (drop === 0) return new THREE.Vector2(v.y, v.z);
  if (drop === 1) return new THREE.Vector2(v.x, v.z);
  return new THREE.Vector2(v.x, v.y);
}

/** triangle-triangle intersection test. */
export function triTriIntersect(t1: WorldTri, t2: WorldTri): boolean {
  // AABB reject
  const e1 = triAABB(t1); const e2 = triAABB(t2);
  if (!aabbOverlap(e1, e2, 1e-9)) return false;
  // check edges of t1 vs t2 and vice versa + coplanar overlap heuristics
  if (segTriIntersect(t1.a, t1.b, t2) || segTriIntersect(t1.b, t1.c, t2) || segTriIntersect(t1.c, t1.a, t2)) return true;
  if (segTriIntersect(t2.a, t2.b, t1) || segTriIntersect(t2.b, t2.c, t1) || segTriIntersect(t2.c, t2.a, t1)) return true;
  // coplanar containment
  const n1 = cross(sub(t1.b, t1.a), sub(t1.c, t1.a));
  const n2 = cross(sub(t2.b, t2.a), sub(t2.c, t2.a));
  if (dot(n1, n2) !== 0 && Math.abs(orient(t1.a, t2.a, t2.b, t2.c)) < 1e-9 && Math.abs(orient(t2.a, t1.a, t1.b, t1.c)) < 1e-9) {
    // coplanar: check vertex containment + edge crossing (approx via distance)
    if (pointInTri(t1.a, t2, n2) || pointInTri(t2.a, t1, n1)) return true;
  }
  return false;
}

/** squared min distance between two triangles (no intersection check; see triTriIntersect). */
export function triTriDistSq(t1: WorldTri, t2: WorldTri): number {
  let best = Infinity;
  // vertex-to-triangle both directions
  best = Math.min(best, pointTriDistSq(t1.a, t2), pointTriDistSq(t1.b, t2), pointTriDistSq(t1.c, t2));
  best = Math.min(best, pointTriDistSq(t2.a, t1), pointTriDistSq(t2.b, t1), pointTriDistSq(t2.c, t1));
  if (best <= 1e-18) return 0;
  // segment-segment edges (9)
  best = Math.min(best, segSegDistSq(t1.a, t1.b, t2.a, t2.b), segSegDistSq(t1.a, t1.b, t2.b, t2.c), segSegDistSq(t1.a, t1.b, t2.c, t2.a));
  best = Math.min(best, segSegDistSq(t1.b, t1.c, t2.a, t2.b), segSegDistSq(t1.b, t1.c, t2.b, t2.c), segSegDistSq(t1.b, t1.c, t2.c, t2.a));
  best = Math.min(best, segSegDistSq(t1.c, t1.a, t2.a, t2.b), segSegDistSq(t1.c, t1.a, t2.b, t2.c), segSegDistSq(t1.c, t1.a, t2.c, t2.a));
  return best;
}

// ---------------- AABB ----------------

export interface AABB { min: THREE.Vector3; max: THREE.Vector3; }

/** B3D v5.6e connected component of a mesh (world-space). */
export interface MeshComponent { triCount: number; center: THREE.Vector3; bbox: AABB; }

/**
 * B3D v5.6e: group a `MeshNode`'s triangles into connected components by shared quantized
 * vertices (`EDGE_QUANT=1e-5`) via Union-Find. World-space. Collapsed-pole / degenerate
 * triangles (<3 distinct quantized keys) are ignored. Returns per-component `{triCount, center, bbox}`.
 */
export function meshConnectedComponents(mesh: SceneNode, worldMatrix: THREE.Matrix4): MeshComponent[] {
  const tris = meshWorldTriangles(mesh, worldMatrix);
  const n = tris.length; if (n === 0) return [];
  const keys: Array<[string, string, string]> = [];
  const centroids: THREE.Vector3[] = [];
  const mins: THREE.Vector3[] = []; const maxs: THREE.Vector3[] = [];
  const validTriIdx: number[] = [];
  for (let t = 0; t < n; t++) {
    const tr = tris[t]!;
    const ka = qKey(tr.a); const kb = qKey(tr.b); const kc = qKey(tr.c);
    if (ka === kb || kb === kc || kc === ka) continue; // collapsed pole / degenerate
    if (triArea(tr.a, tr.b, tr.c) < DEGENERATE_AREA) continue; // degenerate triangle
    keys.push([ka, kb, kc]);
    centroids.push(triCenter3(tr.a, tr.b, tr.c));
    mins.push(new THREE.Vector3(Math.min(tr.a.x, tr.b.x, tr.c.x), Math.min(tr.a.y, tr.b.y, tr.c.y), Math.min(tr.a.z, tr.b.z, tr.c.z)));
    maxs.push(new THREE.Vector3(Math.max(tr.a.x, tr.b.x, tr.c.x), Math.max(tr.a.y, tr.b.y, tr.c.y), Math.max(tr.a.z, tr.b.z, tr.c.z)));
    validTriIdx.push(t);
  }
  const m = keys.length; if (m === 0) return [];
  const parent = Array.from({ length: m }, (_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; } return x; };
  const union = (a: number, b: number): void => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[ra] = rb; };
  const edgeKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const edgeToTri = new Map<string, number>();
  for (let t = 0; t < m; t++) {
    const [ka, kb, kc] = keys[t]!;
    for (const k of [edgeKey(ka, kb), edgeKey(kb, kc), edgeKey(kc, ka)]) { const prev = edgeToTri.get(k); if (prev !== undefined) union(prev, t); else edgeToTri.set(k, t); }
  }
  const byRoot = new Map<number, number[]>();
  for (let t = 0; t < m; t++) { const r = find(t); const arr = byRoot.get(r); if (arr) arr.push(t); else byRoot.set(r, [t]); }
  const out: MeshComponent[] = [];
  for (const members of byRoot.values()) {
    const center = new THREE.Vector3();
    const bbMin = new THREE.Vector3(Infinity, Infinity, Infinity); const bbMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    for (const t of members) { center.add(centroids[t]!); bbMin.min(mins[t]!); bbMax.max(maxs[t]!); }
    center.multiplyScalar(1 / members.length);
    out.push({ triCount: members.length, center, bbox: { min: bbMin, max: bbMax } });
  }
  return out;
}

export function triAABB(t: WorldTri): AABB {
  const min = new THREE.Vector3(Math.min(t.a.x, t.b.x, t.c.x), Math.min(t.a.y, t.b.y, t.c.y), Math.min(t.a.z, t.b.z, t.c.z));
  const max = new THREE.Vector3(Math.max(t.a.x, t.b.x, t.c.x), Math.max(t.a.y, t.b.y, t.c.y), Math.max(t.a.z, t.b.z, t.c.z));
  return { min, max };
}

export function aabbOverlap(a: AABB, b: AABB, eps = 0): boolean {
  return a.min.x <= b.max.x + eps && b.min.x <= a.max.x + eps &&
    a.min.y <= b.max.y + eps && b.min.y <= a.max.y + eps &&
    a.min.z <= b.max.z + eps && b.min.z <= a.max.z + eps;
}

/** signed separation between two AABBs: >0 gap, <0 penetration. */
export function aabbSeparation(a: AABB, b: AABB): number {
  return Math.max(a.min.x - b.max.x, b.min.x - a.max.x, a.min.y - b.max.y, b.min.y - a.max.y, a.min.z - b.max.z, b.min.z - a.max.z);
}

export function trisAABB(tris: WorldTri[]): AABB | null {
  if (tris.length === 0) return null;
  const min = new THREE.Vector3(Infinity, Infinity, Infinity); const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const t of tris) {
    min.min(t.a).min(t.b).min(t.c); max.max(t.a).max(t.b).max(t.c);
  }
  return { min, max };
}

export interface MeshPairResult { distance: number; intersects: boolean; }

/**
 * Exact min surface-to-surface distance between two triangle soups + intersection flag.
 * AABB-overlap pre-culling + per-triangle AABB culling.
 */
export function meshApart(trisA: WorldTri[], trisB: WorldTri[]): MeshPairResult {
  if (trisA.length === 0 || trisB.length === 0) return { distance: Infinity, intersects: false };
  const boxesA = trisA.map((t) => ({ t, bb: triAABB(t) }));
  const boxesB = trisB.map((t) => ({ t, bb: triAABB(t) }));

  // BVH broadphase over B
  const bvhB = buildBVH(boxesB);

  let best = Infinity;
  const cand = new Set<number>();
  for (const x of boxesA) {
    const reach = best === Infinity ? Infinity : Math.sqrt(best) + 1e-9;
    cand.clear(); queryBVH(bvhB, expandAABB(x.bb, reach), cand);
    for (const j of cand) {
      const y = boxesB[j]!;
      if (aabbSeparation(x.bb, y.bb) > Math.sqrt(best) && best !== Infinity) continue;
      const d2 = triTriDistSq(x.t, y.t);
      if (d2 < best) best = d2;
      if (best <= 1e-18) break;
    }
    if (best <= 1e-18) break;
  }
  if (best === Infinity) best = 0;

  // intersection sweep (overlapping AABBs only, BVH query)
  let intersects = false;
  for (const x of boxesA) {
    cand.clear(); queryBVH(bvhB, expandAABB(x.bb, 1e-7), cand);
    for (const j of cand) { const y = boxesB[j]!; if (!aabbOverlap(x.bb, y.bb, 1e-9)) continue; if (triTriIntersect(x.t, y.t)) { intersects = true; break; } }
    if (intersects) break;
  }
  if (intersects) best = 0;
  return { distance: Math.sqrt(best), intersects };
}

// ---- AABB BVH ----
export interface BVHNode { bb: AABB; left?: BVHNode; right?: BVHNode; tris?: number[]; }

/** Reusable BVH over world-space triangles. `items[i]` corresponds to `node.tris` leaf indices. */
export interface TriangleBVH {
  root: BVHNode;
  items: Array<{ t: WorldTri; bb: AABB }>;
}

/** Build a triangle BVH once; callers should reuse it for many queries. */
export function buildTriangleBVH(tris: WorldTri[]): TriangleBVH {
  const items = tris.map((t) => ({ t, bb: triAABB(t) }));
  return { root: buildBVH(items), items };
}
function expandAABB(bb: AABB, m: number): AABB {
  if (m === Infinity) return { min: new THREE.Vector3(-Infinity, -Infinity, -Infinity), max: new THREE.Vector3(Infinity, Infinity, Infinity) };
  return { min: bb.min.clone().subScalar(m), max: bb.max.clone().addScalar(m) };
}
function unionAABB(a: AABB, b: AABB): AABB { return { min: a.min.clone().min(b.min), max: a.max.clone().max(b.max) }; }
function aabbUnion(list: Array<{ bb: AABB }>): AABB {
  let r: AABB = { min: new THREE.Vector3(Infinity, Infinity, Infinity), max: new THREE.Vector3(-Infinity, -Infinity, -Infinity) };
  for (const x of list) r = unionAABB(r, x.bb); return r;
}
function buildBVH(items: Array<{ t: WorldTri; bb: AABB }>, idxs: number[] = items.map((_, i) => i), depth = 0): BVHNode {
  if (idxs.length <= 4 || depth > 24) return { bb: aabbUnion(idxs.map((i) => items[i]!)), tris: idxs };
  const bb = aabbUnion(idxs.map((i) => items[i]!));
  // split along longest axis at median center
  const size = bb.max.clone().sub(bb.min);
  const axis = size.x >= size.y && size.x >= size.z ? 0 : size.y >= size.z ? 1 : 2;
  const sorted = idxs.slice().sort((a, b) => centerComp(items[a]!.bb, axis) - centerComp(items[b]!.bb, axis));
  const mid = sorted.length >> 1;
  const left = buildBVH(items, sorted.slice(0, mid), depth + 1);
  const right = buildBVH(items, sorted.slice(mid), depth + 1);
  return { bb, left, right };
}
function centerComp(bb: AABB, axis: number): number { return ((bb.min.getComponent(axis) + bb.max.getComponent(axis)) / 2); }
/** B3D v5.6e self-intersection scan result. */
export interface SelfIntersectionResult { count: number; firstCenter?: THREE.Vector3; }

/**
 * B3D v5.6e: `meshSelfIntersections(tris)`. BVH broadphase over overlapping triangle AABBs
 * (`aabbOverlap(bb1, bb2, 1e-7)`); skip `j<=i`; skip pairs sharing any quantized vertex (`qKey`);
 * skip collapsed-pole / degenerate triangles (area `< DEGENERATE_AREA`, `<3` distinct keys);
 * `triTriIntersect`. Stops early on first hit (`count=1`, `firstCenter` = midpoint of triangle
 * centroids) to stay fast; `{count:0}` when clean.
 */
export function meshSelfIntersections(tris: WorldTri[]): SelfIntersectionResult {
  // filter valid (non-collapsed, non-degenerate) triangles
  const valid: WorldTri[] = [];
  const vKeys: Array<[string, string, string]> = [];
  for (const t of tris) {
    const ka = qKey(t.a); const kb = qKey(t.b); const kc = qKey(t.c);
    if (ka === kb || kb === kc || kc === ka) continue; // collapsed pole
    if (triArea(t.a, t.b, t.c) < DEGENERATE_AREA) continue; // degenerate
    valid.push(t); vKeys.push([ka, kb, kc]);
  }
  const n = valid.length; if (n < 2) return { count: 0 };
  const bvh = buildTriangleBVH(valid);
  const cand = new Set<number>();
  const sharesVertex = (i: number, j: number): boolean => {
    const A = vKeys[i]!; const B = vKeys[j]!;
    return A[0] === B[0] || A[0] === B[1] || A[0] === B[2] || A[1] === B[0] || A[1] === B[1] || A[1] === B[2] || A[2] === B[0] || A[2] === B[1] || A[2] === B[2];
  };
  for (let i = 0; i < n; i++) {
    const ti = valid[i]!; const bb1 = triAABB(ti);
    cand.clear();
    queryBVH(bvh.root, expandAABB(bb1, 1e-7), cand);
    for (const j of cand) {
      if (j <= i) continue;
      if (sharesVertex(i, j)) continue;
      const tj = valid[j]!; const bb2 = triAABB(tj);
      if (!aabbOverlap(bb1, bb2, 1e-7)) continue;
      if (triTriIntersect(ti, tj)) {
        const ci = triCenter3(ti.a, ti.b, ti.c); const cj = triCenter3(tj.a, tj.b, tj.c);
        return { count: 1, firstCenter: midpoint(ci, cj) };
      }
    }
  }
  return { count: 0 };
}

function queryBVH(node: BVHNode, q: AABB, out: Set<number>): void {
  if (!aabbOverlap(node.bb, q, 0)) return;
  if (node.tris) { for (const t of node.tris) out.add(t); return; }
  if (node.left) queryBVH(node.left, q, out); if (node.right) queryBVH(node.right, q, out);
}

/** Möller–Trumbore; returns t>eps intersection. */
export function rayTriangle(origin: THREE.Vector3, dir: THREE.Vector3, t: WorldTri, eps = 1e-9): number | null {
  const { a, b, c } = t;
  const e1 = sub(b, a); const e2 = sub(c, a);
  const pvec = cross(dir, e2); const det = dot(e1, pvec);
  if (Math.abs(det) < eps) return null;
  const inv = 1 / det; const tvec = sub(origin, a); const u = dot(tvec, pvec) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const qvec = cross(tvec, e1); const v = dot(dir, qvec) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const tt = dot(e2, qvec) * inv;
  if (tt <= 1e-7) return null;
  return tt;
}

/** minimum distance from a point to a triangle soup. */
export function pointToMeshDist(p: THREE.Vector3, tris: WorldTri[]): number {
  let best = Infinity;
  for (const t of tris) { const d2 = pointTriDistSq(p, t); if (d2 < best) best = d2; }
  return Math.sqrt(best);
}

/** point strictly inside a closed mesh via ray-casting parity. */
const RAY_DIR = new THREE.Vector3(0.53729975, 0.83345681, 0.13724519).normalize();

export function pointInsideMesh(p: THREE.Vector3, tris: WorldTri[]): boolean {
  let hits = 0;
  for (const t of tris) { if (rayTriangle(p, RAY_DIR, t) !== null) hits++; }
  return hits % 2 === 1;
}

// Conservative slab test. Near-zero direction components are treated as parallel
// to avoid `0 * Infinity = NaN`. No `tmax >= 1e-7` prune: `rayTriangle` owns
// its own `tt > 1e-7` + barycentric epsilon logic; this test must not drop hits.
const RAY_SLAB_EPS = 1e-9;

function rayAabb(origin: THREE.Vector3, dir: THREE.Vector3, bb: AABB): boolean {
  let tmin = -Infinity;
  let tmax = Infinity;
  const o = [origin.x, origin.y, origin.z];
  const d = [dir.x, dir.y, dir.z];
  const mn = [bb.min.x, bb.min.y, bb.min.z];
  const mx = [bb.max.x, bb.max.y, bb.max.z];

  for (let axis = 0; axis < 3; axis++) {
    const oa = o[axis]!;
    const da = d[axis]!;
    const min = mn[axis]!;
    const max = mx[axis]!;
    if (!Number.isFinite(oa) || !Number.isFinite(min) || !Number.isFinite(max)) return false;
    // `da` is finite for B3D rays; guard near-zero to prevent NaN from `0 * Infinity`.
    if (!Number.isFinite(da) || Math.abs(da) < 1e-12) {
      if (oa < min - RAY_SLAB_EPS || oa > max + RAY_SLAB_EPS) return false;
      continue;
    }
    const inv = 1 / da;
    let t1 = (min - RAY_SLAB_EPS - oa) * inv;
    let t2 = (max + RAY_SLAB_EPS - oa) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  return true;
}

function countRayHits(node: BVHNode, origin: THREE.Vector3, dir: THREE.Vector3, bvh: TriangleBVH): number {
  if (!rayAabb(origin, dir, node.bb)) return 0;
  if (node.tris) {
    let hits = 0;
    for (const i of node.tris) { if (rayTriangle(origin, dir, bvh.items[i]!.t) !== null) hits++; }
    return hits;
  }
  let hits = 0;
  if (node.left) hits += countRayHits(node.left, origin, dir, bvh);
  if (node.right) hits += countRayHits(node.right, origin, dir, bvh);
  return hits;
}

/** BVH-accelerated ray-casting parity; output matches `pointInsideMesh(p, tris)`. */
export function pointInsideMeshBvh(p: THREE.Vector3, bvh: TriangleBVH): boolean {
  if (bvh.items.length === 0) return false;
  const hits = countRayHits(bvh.root, p, RAY_DIR, bvh);
  return hits % 2 === 1;
}

/** squared distance from a point to an AABB; lower bound for squared distance to any triangle inside. */
export function aabbDistanceSq(p: THREE.Vector3, bb: AABB): number {
  const dx = Math.max(bb.min.x - p.x, 0, p.x - bb.max.x);
  const dy = Math.max(bb.min.y - p.y, 0, p.y - bb.max.y);
  const dz = Math.max(bb.min.z - p.z, 0, p.z - bb.max.z);
  return dx * dx + dy * dy + dz * dz;
}

const POINT_MESH_EPS = 1e-12;

/** BVH best-first point-to-mesh distance; leaves use exact `pointTriDistSq`. */
export function pointToMeshDistBvh(p: THREE.Vector3, bvh: TriangleBVH): number {
  if (bvh.items.length === 0) return Infinity;
  let best = Infinity;
  const queue: Array<{ node: BVHNode; lower: number }> = [{ node: bvh.root, lower: aabbDistanceSq(p, bvh.root.bb) }];

  while (queue.length > 0) {
    // linear-scan best-first extraction; meshes are already culled to a small candidate set.
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i]!.lower < queue[bestIdx]!.lower) bestIdx = i;
    const item = queue.splice(bestIdx, 1)[0]!;
    if (item.lower > best + POINT_MESH_EPS) continue;
    const node = item.node;
    if (node.tris) {
      for (const i of node.tris) {
        const d2 = pointTriDistSq(p, bvh.items[i]!.t);
        if (d2 < best) best = d2;
        if (best === 0) return 0;
      }
      continue;
    }
    if (node.left) {
      const lower = aabbDistanceSq(p, node.left.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.left, lower });
    }
    if (node.right) {
      const lower = aabbDistanceSq(p, node.right.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.right, lower });
    }
  }
  return Math.sqrt(best);
}

// ---------------- symmetry (B3D v4 verify_symmetric), O(N) spatial hash ----------------

export function symmetricCheck(points: THREE.Vector3[], planePoint: THREE.Vector3, planeNormal: THREE.Vector3, tol: number): boolean {
  const n = planeNormal.clone().normalize();
  const cell = Math.max(tol, 1e-6);
  const grid = new Map<number, number[]>();
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const cx = Math.floor(p.x / cell); const cy = Math.floor(p.y / cell); const cz = Math.floor(p.z / cell);
    const k = cellKey(cx, cy, cz);
    let arr = grid.get(k); if (!arr) { arr = []; grid.set(k, arr); } arr.push(i);
  }
  const tolSq = tol * tol;
  const reflected = points.map((p) => reflectPoint(p, planePoint, n));
  const cellHasNeighbor = (arr: number[] | undefined, target: THREE.Vector3): boolean => {
    if (!arr) return false;
    for (const j of arr) { const q = points[j]!; if (q.distanceToSquared(target) <= tolSq + 1e-12) return true; }
    return false;
  };
  const hasNeighbor = (target: THREE.Vector3): boolean => {
    const cx = Math.floor(target.x / cell); const cy = Math.floor(target.y / cell); const cz = Math.floor(target.z / cell);
    // Check own cell `(0,0,0)` first; visit the other 26 cells only on miss.
    if (cellHasNeighbor(grid.get(cellKey(cx, cy, cz)), target)) return true;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dy === 0 && dz === 0) continue;
      if (cellHasNeighbor(grid.get(cellKey(cx + dx, cy + dy, cz + dz)), target)) return true;
    }
    return false;
  };
  for (let i = 0; i < reflected.length; i++) { if (!hasNeighbor(reflected[i]!)) return false; }
  return true;
}

/** Fast 32-bit integer mixing for spatial-hash keys; no string allocations. Numeric collisions are safe because exact distance is still checked. */
function cellKey(x: number, y: number, z: number): number {
  let h = 0x811c9dc5 | 0;
  h = Math.imul(h ^ (x | 0), 0x01000193);
  h = Math.imul(h ^ (y | 0), 0x01000193);
  h = Math.imul(h ^ (z | 0), 0x01000193);
  h ^= h >>> 16;
  return h | 0;
}

export function reflectPoint(p: THREE.Vector3, planePoint: THREE.Vector3, planeNormalUnit: THREE.Vector3): THREE.Vector3 {
  const d = dot(sub(p, planePoint), planeNormalUnit);
  return p.clone().sub(planeNormalUnit.clone().multiplyScalar(2 * d));
}

// ---------------- duplicate detection (B3D v4 verify_no_duplicates) ----------------

export interface MeshSig { center: THREE.Vector3; size: THREE.Vector3; tris: number; }

export function meshSignature(tris: WorldTri[], trisCount: number): MeshSig | null {
  const bb = trisAABB(tris); if (!bb) return null;
  return { center: bb.min.clone().add(bb.max).multiplyScalar(0.5), size: bb.max.clone().sub(bb.min), tris: trisCount };
}

// ===================== B3D v5.5 additive helpers (closest point + signed distance) =====================

/**
 * BVH-accelerated closest point on a triangle soup. Best-first traversal over `BVHNode`,
 * leaves use exact `closestPointOnTriangle`. Returns world-space closest point.
 */
export function closestPointOnTriangleBvh(p: THREE.Vector3, bvh: TriangleBVH): THREE.Vector3 {
  if (bvh.items.length === 0) return p.clone();
  let best = Infinity;
  let bestPoint = p.clone();
  // seed with a full leaf scan lower bound; best-first prune by AABB lower bound
  const queue: Array<{ node: BVHNode; lower: number }> = [{ node: bvh.root, lower: aabbDistanceSq(p, bvh.root.bb) }];
  while (queue.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i]!.lower < queue[bestIdx]!.lower) bestIdx = i;
    const item = queue.splice(bestIdx, 1)[0]!;
    if (item.lower > best + POINT_MESH_EPS) continue;
    const node = item.node;
    if (node.tris) {
      for (const i of node.tris) {
        const cp = closestPointOnTriangle(p, bvh.items[i]!.t);
        const d2 = p.distanceToSquared(cp);
        if (d2 < best) { best = d2; bestPoint = cp; }
      }
      continue;
    }
    if (node.left) {
      const lower = aabbDistanceSq(p, node.left.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.left, lower });
    }
    if (node.right) {
      const lower = aabbDistanceSq(p, node.right.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.right, lower });
    }
  }
  return bestPoint;
}

/** result of `closestTriangleOnBvh`. */
export interface ClosestTriangle { point: THREE.Vector3; normal: THREE.Vector3; distSq: number; }

/**
 * B3D v5.6e: BVH-accelerated closest point on a triangle soup + the closest triangle's
 * normalized face normal + squared distance. Best-first traversal (same as `closestPointOnTriangleBvh`);
 * O(log T), no per-triangle BVH. Degenerate/empty -> `(0,1,0)` normal.
 */
export function closestTriangleOnBvh(p: THREE.Vector3, bvh: TriangleBVH): ClosestTriangle {
  if (bvh.items.length === 0) return { point: p.clone(), normal: new THREE.Vector3(0, 1, 0), distSq: Infinity };
  let best = Infinity;
  let bestPoint = p.clone();
  let bestNormal = new THREE.Vector3(0, 1, 0);
  const queue: Array<{ node: BVHNode; lower: number }> = [{ node: bvh.root, lower: aabbDistanceSq(p, bvh.root.bb) }];
  while (queue.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i]!.lower < queue[bestIdx]!.lower) bestIdx = i;
    const item = queue.splice(bestIdx, 1)[0]!;
    if (item.lower > best + POINT_MESH_EPS) continue;
    const node = item.node;
    if (node.tris) {
      for (const i of node.tris) {
        const t = bvh.items[i]!.t;
        const cp = closestPointOnTriangle(p, t);
        const d2 = p.distanceToSquared(cp);
        if (d2 < best) {
          best = d2; bestPoint = cp;
          const n = cross(sub(t.b, t.a), sub(t.c, t.a));
          if (n.lengthSq() < 1e-20) bestNormal.set(0, 1, 0); else bestNormal = n.normalize();
        }
      }
      continue;
    }
    if (node.left) {
      const lower = aabbDistanceSq(p, node.left.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.left, lower });
    }
    if (node.right) {
      const lower = aabbDistanceSq(p, node.right.bb);
      if (lower <= best + POINT_MESH_EPS) queue.push({ node: node.right, lower });
    }
  }
  return { point: bestPoint, normal: bestNormal, distSq: best };
}

/**
 * Exact signed distance to a closed mesh triangle soup: `(inside ? -1 : +1) * minDistance`,
 * + `offset`. Reuses `pointToMeshDistBvh` + `pointInsideMeshBvh` (ray-casting parity).
 */
export function signedDistanceToMeshBvh(p: THREE.Vector3, bvh: TriangleBVH, offset = 0): number {
  if (bvh.items.length === 0) return offset;
  const d = pointToMeshDistBvh(p, bvh);
  const inside = pointInsideMeshBvh(p, bvh);
  return (inside ? -d : d) + offset;
}

/** closest point on a closed mesh + signed distance + inside flag. */
export interface ClosestSurface { point: THREE.Vector3; distance: number; signedDistance: number; inside: boolean; }
export function closestSurfaceBvh(p: THREE.Vector3, bvh: TriangleBVH, offset = 0): ClosestSurface {
  const point = closestPointOnTriangleBvh(p, bvh);
  const distance = p.distanceTo(point);
  const inside = bvh.items.length > 0 ? pointInsideMeshBvh(p, bvh) : false;
  return { point, distance, signedDistance: (inside ? -distance : distance) + offset, inside };
}
