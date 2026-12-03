/**
 * B3D v5.5 Blender-style Dynamic Topology (Dyntopo) + remeshing.
 *
 * - **Botsch-Kobbelt incremental isotropic remeshing** (`remesh mode:isotropic`):
 *   split `>4/3 L`, collapse `<4/5 L` (2-manifold link condition `|N(u) ∩ N(v)| == 2`),
 *   valence-flip `Δ Σ|deg−6| < 0`, tangential relaxation + BVH projection.
 * - **Blender Voxel Remesh + multi-mesh welding** (`remesh mode:voxel`): combined union SDF +
 *   Dual Surface Nets + Taubin.
 * - **Dyntopo local refinement** restricted to the brush sphere.
 *
 * Live adjacency + `aliveVert`/`aliveTri` tracking (no stale indices across split/collapse/flip).
 * Open-mesh boundary vertices (`tris.length===1`) preserved on collapse + tangential relaxation.
 * Pure TypeScript. NO `eval`/`new Function`/`Math.random`/`any`. `MAX_TRIS_PER_NODE`,`MAX_TOTAL_TRIS`.
 */
import * as THREE from 'three';
import { DslError } from '../dsl/errors';
import type { TriangleBVH, WorldTri } from './meshQuery';
import { buildTriangleBVH, closestPointOnTriangleBvh, trisAABB } from './meshQuery';
import { recompute, triangleCount, MAX_TRIS_PER_NODE } from './modifiers';
import { extractSurfaceNets, smin, type SdfAABB } from './sdf';
import type { Tri } from './create';

export { MAX_TRIS_PER_NODE };

// ---------------- data structures ----------------

export interface RemeshVertex { p: THREE.Vector3; }
export interface RemeshTri { a: number; b: number; c: number; }
export interface RemeshMesh { verts: RemeshVertex[]; tris: RemeshTri[]; }
/** per-pass live flags (FIX 3: track deleted tri/vert; never read stale indices). */
export interface RemeshState { aliveVert: boolean[]; aliveTri: boolean[]; }

export interface EdgeRec {
  u: number; v: number; tris: number[]; opp: number[]; boundary: boolean;
}
export interface Adjacency {
  edges: EdgeRec[];
  edgeMap: Map<string, number>;
  vertTris: number[][];
  vertEdges: number[][];
  vertNeighbors: number[][];
  /** boundary vertex: incident edge with `tris.length===1`. */
  boundaryVert: boolean[];
}

export function edgeKey(u: number, v: number): string { return u < v ? `${u}_${v}` : `${v}_${u}`; }

/** rebuild full adjacency from alive triangles. */
export function rebuildAdjacency(mesh: RemeshMesh, state?: RemeshState): Adjacency {
  const nv = mesh.verts.length;
  const vertTris: number[][] = Array.from({ length: nv }, () => []);
  const vertEdges: number[][] = Array.from({ length: nv }, () => []);
  const vertNeighbors: number[][] = Array.from({ length: nv }, () => []);
  const boundaryVert = new Array<boolean>(nv).fill(false);
  const edgeMap = new Map<string, number>();
  const edges: EdgeRec[] = [];

  const addEdge = (u: number, v: number, triId: number, opp: number): void => {
    const k = edgeKey(u, v);
    let id = edgeMap.get(k);
    if (id === undefined) {
      id = edges.length; edgeMap.set(k, id);
      edges.push({ u: Math.min(u, v), v: Math.max(u, v), tris: [], opp: [], boundary: true });
    }
    const e = edges[id]!;
    e.tris.push(triId); e.opp.push(opp);
    vertEdges[u]!.push(id); vertEdges[v]!.push(id);
    vertNeighbors[u]!.push(v); vertNeighbors[v]!.push(u);
  };

  for (let t = 0; t < mesh.tris.length; t++) {
    if (state && !state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    if (state && (!state.aliveVert[tr.a] || !state.aliveVert[tr.b] || !state.aliveVert[tr.c])) continue;
    vertTris[tr.a]!.push(t); vertTris[tr.b]!.push(t); vertTris[tr.c]!.push(t);
    addEdge(tr.a, tr.b, t, tr.c); addEdge(tr.b, tr.c, t, tr.a); addEdge(tr.c, tr.a, t, tr.b);
  }
  // boundary + dedup neighbors
  for (const e of edges) {
    e.boundary = e.tris.length === 1;
    if (e.tris.length === 1) { boundaryVert[e.u] = true; boundaryVert[e.v] = true; }
  }
  for (let v = 0; v < nv; v++) {
    // dedup vertNeighbors
    const set = new Set(vertNeighbors[v]!);
    vertNeighbors[v] = [...set];
    const edgeSet = new Set(vertEdges[v]!); vertEdges[v] = [...edgeSet];
  }
  return { edges, edgeMap, vertTris, vertEdges, vertNeighbors, boundaryVert };
}

/**
 * **2-manifold link condition** for edge `(u,v)`: manifold edge (`tris.length===2`) AND
 * `|N(u) ∩ N(v)| == 2` (exactly the two opposite verts `c1,c2`). Rejects pinch/bowtie.
 * `excludeBoundary` rejects boundary edges + boundary endpoints.
 */
export function linkCondition(adj: Adjacency, u: number, v: number, excludeBoundary = true): boolean {
  const e = adj.edgeMap.get(edgeKey(u, v)); if (e === undefined) return false;
  const rec = adj.edges[e]!;
  if (rec.tris.length !== 2) return false; // interior manifold edge
  // common neighbors |N(u) ∩ N(v)| == 2
  const nu = new Set(adj.vertNeighbors[u]!.filter((x) => x !== v));
  const nv = adj.vertNeighbors[v]!.filter((x) => x !== u);
  let common = 0;
  for (const x of nv) if (nu.has(x)) common++;
  if (common !== 2) return false;
  if (excludeBoundary && (adj.boundaryVert[u] || adj.boundaryVert[v])) return false;
  return true;
}

// ---------------- state ----------------

export function makeState(mesh: RemeshMesh): RemeshState {
  return { aliveVert: new Array<boolean>(mesh.verts.length).fill(true), aliveTri: new Array<boolean>(mesh.tris.length).fill(true) };
}

function triArea2(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  const ux = b.x - a.x; const uy = b.y - a.y; const uz = b.z - a.z;
  const vx = c.x - a.x; const vy = c.y - a.y; const vz = c.z - a.z;
  const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
  return nx * nx + ny * ny + nz * nz;
}
function triNormal(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 {
  const ux = b.x - a.x; const uy = b.y - a.y; const uz = b.z - a.z;
  const vx = c.x - a.x; const vy = c.y - a.y; const vz = c.z - a.z;
  return new THREE.Vector3(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}
function triCentroid(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 { return new THREE.Vector3((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3); }

// ---------------- ops ----------------

/** Split edge `(u,v)` at midpoint; preserve winding. Returns new vertex id. */
export function splitEdge(mesh: RemeshMesh, state: RemeshState, adj: Adjacency, u: number, v: number, line: number): number {
  const e = adj.edgeMap.get(edgeKey(u, v)); if (e === undefined) return -1;
  const rec = adj.edges[e]!;
  const incident = rec.tris.slice();
  // cap before adding
  const predicted = countAlive(state.aliveTri) + incident.length; // each incident tri -> +1 net; +mid
  if (predicted + 1 > MAX_TRIS_PER_NODE) throw new DslError(`remesh split would exceed MAX_TRIS_PER_NODE=${MAX_TRIS_PER_NODE}`, line, 1, 'semantic');
  const mid = mesh.verts[u]!.p.clone().add(mesh.verts[v]!.p).multiplyScalar(0.5);
  const m = mesh.verts.length;
  mesh.verts.push({ p: mid }); state.aliveVert.push(true);
  // remove incident tris; re-add split
  for (const t of incident) state.aliveTri[t] = false;
  for (const t of incident) {
    const tr = mesh.tris[t]!;
    // find orientation of (u,v) in tri
    const seq = [tr.a, tr.b, tr.c];
    // locate edge
    let iu = -1; let iv = -1;
    for (let i = 0; i < 3; i++) { if (seq[i] === u) iu = i; if (seq[i] === v) iv = i; }
    // third vertex w
    const w = seq.find((x) => x !== u && x !== v)!;
    // preserve winding: tri contains (u,v) or (v,u)
    const edgeUVforward = (iu + 1) % 3 === iv; // tri has u->v
    if (edgeUVforward) {
      // (u,v,w) -> (u,m,w)+(m,v,w)
      addTri(mesh, state, u, m, w); addTri(mesh, state, m, v, w);
    } else {
      // (v,u,w) -> (v,m,w)+(m,u,w)
      addTri(mesh, state, v, m, w); addTri(mesh, state, m, u, w);
    }
  }
  return m;
}

function addTri(mesh: RemeshMesh, state: RemeshState, a: number, b: number, c: number): number {
  const id = mesh.tris.length; mesh.tris.push({ a, b, c }); state.aliveTri.push(true); return id;
}

/**
 * Batch 1→N subdivision for a set of marked edges using one adjacency snapshot.
 * Each alive triangle with `k` marked edges becomes `k+1` triangles (k=0→1, 1→2, 2→3, 3→4),
 * sharing midpoints across adjacent triangles and preserving CCW winding.
 * `onCap='throw'` raises when the predicted count exceeds `maxTri`; `'stop'` returns -1.
 * O(T + E) with zero adjacency rebuilds inside the loop.
 */
function subdivideMarkedEdges(mesh: RemeshMesh, state: RemeshState, marked: Set<string>, maxTri: number, line: number, onCap: 'throw' | 'stop'): number {
  const T0 = mesh.tris.length;
  let predicted = 0;
  for (let t = 0; t < T0; t++) {
    if (!state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    let k = 0;
    if (marked.has(edgeKey(tr.a, tr.b))) k++;
    if (marked.has(edgeKey(tr.b, tr.c))) k++;
    if (marked.has(edgeKey(tr.c, tr.a))) k++;
    predicted += k === 0 ? 1 : k + 1;
  }
  if (predicted > maxTri) {
    if (onCap === 'throw') throw new DslError(`remesh split would exceed MAX_TRIS_PER_NODE=${maxTri}`, line, 1, 'semantic');
    return -1;
  }
  const mids = new Map<string, number>();
  const getMid = (u: number, v: number): number => {
    const key = edgeKey(u, v);
    const hit = mids.get(key); if (hit !== undefined) return hit;
    const id = mesh.verts.length;
    mesh.verts.push({ p: mesh.verts[u]!.p.clone().add(mesh.verts[v]!.p).multiplyScalar(0.5) });
    state.aliveVert.push(true); mids.set(key, id); return id;
  };
  let splitCount = 0;
  for (let t = 0; t < T0; t++) {
    if (!state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    const a = tr.a; const b = tr.b; const c = tr.c;
    const mAB = marked.has(edgeKey(a, b)) ? getMid(a, b) : -1;
    const mBC = marked.has(edgeKey(b, c)) ? getMid(b, c) : -1;
    const mCA = marked.has(edgeKey(c, a)) ? getMid(c, a) : -1;
    const k = (mAB >= 0 ? 1 : 0) + (mBC >= 0 ? 1 : 0) + (mCA >= 0 ? 1 : 0);
    if (k === 0) continue;
    state.aliveTri[t] = false; splitCount++;
    if (k === 1) {
      if (mAB >= 0) { addTri(mesh, state, a, mAB, c); addTri(mesh, state, mAB, b, c); }
      else if (mBC >= 0) { addTri(mesh, state, b, mBC, a); addTri(mesh, state, mBC, c, a); }
      else { addTri(mesh, state, c, mCA, b); addTri(mesh, state, mCA, a, b); }
    } else if (k === 2) {
      if (mAB >= 0 && mBC >= 0) { addTri(mesh, state, mAB, b, mBC); addTri(mesh, state, a, mAB, mBC); addTri(mesh, state, a, mBC, c); }
      else if (mBC >= 0 && mCA >= 0) { addTri(mesh, state, mBC, c, mCA); addTri(mesh, state, b, mBC, mCA); addTri(mesh, state, b, mCA, a); }
      else { addTri(mesh, state, mCA, a, mAB); addTri(mesh, state, c, mCA, mAB); addTri(mesh, state, c, mAB, b); }
    } else {
      addTri(mesh, state, a, mAB, mCA);
      addTri(mesh, state, mAB, b, mBC);
      addTri(mesh, state, mCA, mBC, c);
      addTri(mesh, state, mAB, mBC, mCA);
    }
  }
  return splitCount;
}

/** triangle quality `4*sqrt(3)*area / (e0^2+e1^2+e2^2)` (1 = equilateral, 0 = degenerate). */
function triQuality(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  const ux = b.x - a.x; const uy = b.y - a.y; const uz = b.z - a.z;
  const vx = c.x - a.x; const vy = c.y - a.y; const vz = c.z - a.z;
  const e0sq = ux * ux + uy * uy + uz * uz;
  const wx = b.x - c.x; const wy = b.y - c.y; const wz = b.z - c.z;
  const e1sq = wx * wx + wy * wy + wz * wz;
  const dx = a.x - c.x; const dy = a.y - c.y; const dz = a.z - c.z;
  const e2sq = dx * dx + dy * dy + dz * dz;
  const sumSq = e0sq + e1sq + e2sq;
  if (sumSq < 1e-24) return 0;
  const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
  const area = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
  return (4 * Math.sqrt(3) * area) / sumSq;
}

/** sorted-vertex-triple key (order-independent duplicate detection). */
function triKey(a: number, b: number, c: number): string { return [a, b, c].sort((x, y) => x - y).join('_'); }

const COLLAPSE_DEGENERATE_AREA2 = 1e-12;
const COLLAPSE_MIN_QUALITY = 0.05;
const COLLAPSE_FOLD_MIN_DOT = 0.1; // reject folds sharper than ~84 degrees
const NB_NONDEGENERATE_EPS = 1e-12;

/**
 * **Anti-inversion & quality guard.** Simulate replacing `u`/`v` with `mid = (p_u + p_v)*0.5`
 * across every alive triangle in `incidentU ∪ incidentV` that is NOT in `edgeTris`.
 * Reject (`false`, no mutation) if ANY surviving triangle would:
 *   1. collapse to degenerate area `triArea2 < 1e-12`, OR
 *   2. flip orientation `nBefore.lengthSq() > 1e-12 && nAfter.dot(nBefore) <= 0`, OR
 *   3. fold sharply `normalized(nAfter).dot(normalized(nBefore)) < 0.1` (nBefore non-degenerate), OR
 *   4. suffer extreme aspect-ratio collapse `4*sqrt(3)*area/(e0^2+e1^2+e2^2) < 0.05` when pre-collapse `>= 0.05`, OR
 *   5. duplicate an already-existing surviving triangle vertex triple.
 */
function collapseQualityGuard(mesh: RemeshMesh, state: RemeshState, adj: Adjacency, u: number, v: number, mid: THREE.Vector3, edgeTris: Set<number>): boolean {
  const incidentU = adj.vertTris[u]!; const incidentV = adj.vertTris[v]!;
  const candidateTris: number[] = [];
  const seenT = new Set<number>();
  for (const t of incidentU) { if (!edgeTris.has(t) && !seenT.has(t)) { seenT.add(t); candidateTris.push(t); } }
  for (const t of incidentV) { if (!edgeTris.has(t) && !seenT.has(t)) { seenT.add(t); candidateTris.push(t); } }

  const candidateSet = new Set<number>(candidateTris);
  const vertAlive = (x: number): boolean => state.aliveVert[x] === true;
  const posOf = (x: number): THREE.Vector3 => (x === u || x === v) ? mid : mesh.verts[x]!.p;

  // already-existing surviving triples NOT affected by this collapse
  const existingKeys = new Set<string>();
  for (let t = 0; t < mesh.tris.length; t++) {
    if (!state.aliveTri[t]) continue;
    if (candidateSet.has(t) || edgeTris.has(t)) continue;
    const tr = mesh.tris[t]!;
    if (!vertAlive(tr.a) || !vertAlive(tr.b) || !vertAlive(tr.c)) continue;
    existingKeys.add(triKey(tr.a, tr.b, tr.c));
  }

  const seen = new Set<string>();
  for (const t of candidateTris) {
    if (!state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    if (!vertAlive(tr.a) || !vertAlive(tr.b) || !vertAlive(tr.c)) continue;
    // original (pre-collapse) triangle
    const oa = mesh.verts[tr.a]!.p; const ob = mesh.verts[tr.b]!.p; const oc = mesh.verts[tr.c]!.p;
    const nBefore = triNormal(oa, ob, oc);
    const nBeforeSq = nBefore.lengthSq();
    const nBeforeNonDegenerate = nBeforeSq > NB_NONDEGENERATE_EPS;
    const qBefore = triQuality(oa, ob, oc);
    // simulated (post-collapse) triangle: u/v -> mid
    const a = posOf(tr.a); const b = posOf(tr.b); const c = posOf(tr.c);
    // triangle could collapse to repeated vertex -> degenerate
    const nAfter = triNormal(a, b, c);
    const area2After = nAfter.lengthSq(); // == triArea2
    // 1. degenerate
    if (triArea2(a, b, c) < COLLAPSE_DEGENERATE_AREA2 || area2After < COLLAPSE_DEGENERATE_AREA2) return false;
    // 2. orientation flip
    if (nBeforeNonDegenerate && nAfter.dot(nBefore) <= 0) return false;
    // 3. sharp fold (~84 deg)
    if (nBeforeNonDegenerate && area2After >= COLLAPSE_DEGENERATE_AREA2) {
      const na = nAfter.clone().normalize(); const nb = nBefore.clone().normalize();
      if (na.dot(nb) < COLLAPSE_FOLD_MIN_DOT) return false;
    }
    // 4. aspect-ratio collapse
    const qAfter = triQuality(a, b, c);
    if (qAfter < COLLAPSE_MIN_QUALITY && qBefore >= COLLAPSE_MIN_QUALITY) return false;
    // 5. duplicate triple
    // map vertex ids for key: u/v both -> u (post-collapse); other ids unchanged
    const keyOf = (x: number): number => (x === v ? u : x);
    const key = triKey(keyOf(tr.a), keyOf(tr.b), keyOf(tr.c));
    if (seen.has(key) || existingKeys.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** Collapse edge `(u,v)` to midpoint. Requires link condition + boundary preservation + anti-inversion/quality guard. Returns true. */
export function collapseEdge(mesh: RemeshMesh, state: RemeshState, adj: Adjacency, u: number, v: number, line: number): boolean {
  if (!state.aliveVert[u] || !state.aliveVert[v]) return false;
  if (!linkCondition(adj, u, v, true)) return false;
  const mid = mesh.verts[u]!.p.clone().add(mesh.verts[v]!.p).multiplyScalar(0.5);
  // gather incident tris of u/v
  const incidentU = adj.vertTris[u]!.slice(); const incidentV = adj.vertTris[v]!.slice();
  const edgeTris = new Set(adj.edges[adj.edgeMap.get(edgeKey(u, v))!]!.tris);
  // anti-inversion & quality guard BEFORE any mutation
  if (!collapseQualityGuard(mesh, state, adj, u, v, mid, edgeTris)) return false;
  // remove the two edge tris
  for (const t of edgeTris) state.aliveTri[t] = false;
  // remap u/v -> u (midpoint); drop degenerate + duplicate
  const remapTris = new Set<number>([...incidentU, ...incidentV]);
  const seenFaces = new Set<string>();
  for (const t of remapTris) {
    if (!state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    const a = tr.a === v ? u : tr.a; const b = tr.b === v ? u : tr.b; const c = tr.c === v ? u : tr.c;
    // drop degenerate
    if (a === b || b === c || a === c) { state.aliveTri[t] = false; continue; }
    const key = [a, b, c].slice().sort((x, y) => x - y).join('_');
    if (seenFaces.has(key)) { state.aliveTri[t] = false; continue; }
    seenFaces.add(key);
    tr.a = a; tr.b = b; tr.c = c;
  }
  mesh.verts[u]!.p.copy(mid);
  state.aliveVert[v] = false;
  // strip references to dead vert v from alive tris: only incidentV can reference v (O(deg(v)), not O(T))
  for (const t of incidentV) { if (!state.aliveTri[t]) continue; const tr = mesh.tris[t]!; if (tr.a === v || tr.b === v || tr.c === v) state.aliveTri[t] = false; }
  void line;
  return true;
}

/** Flip interior edge `(u,v)`. Returns true if flipped. */
export function flipEdge(mesh: RemeshMesh, state: RemeshState, adj: Adjacency, u: number, v: number, valenceCheck = true): boolean {
  void state; // topology mutation reads adjacency; state flags rebuilt by caller
  const e = adj.edgeMap.get(edgeKey(u, v)); if (e === undefined) return false;
  const rec = adj.edges[e]!;
  if (rec.tris.length !== 2) return false; // interior only
  const c1 = rec.opp[0]!; const c2 = rec.opp[1]!;
  if (c1 === c2) return false;
  if (adj.edgeMap.has(edgeKey(c1, c2))) return false; // c1-c2 edge already exists
  const t1 = rec.tris[0]!; const t2 = rec.tris[1]!;
  // valence delta for {u,v,c1,c2}
  if (valenceCheck) {
    const before = valenceDev(adj, u) + valenceDev(adj, v) + valenceDev(adj, c1) + valenceDev(adj, c2);
    const after = valenceDevAfterFlip(adj, u, v, c1, c2);
    if (!(after < before)) return false; // strictly decrease Σ|deg-6|
  }
  // orientation / foldover check
  const pu = mesh.verts[u]!.p; const pv = mesh.verts[v]!.p; const p1 = mesh.verts[c1]!.p; const p2 = mesh.verts[c2]!.p;
  const nBefore1 = triNormal(pu, pv, p1); const nBefore2 = triNormal(pv, pu, p2);
  const nAfter1 = triNormal(pu, p1, p2); const nAfter2 = triNormal(pv, p2, p1);
  if (triArea2(pu, p1, p2) < 1e-12 || triArea2(pv, p2, p1) < 1e-12) return false;
  if (nAfter1.dot(nBefore1) < 0 || nAfter2.dot(nBefore2) < 0) return false; // orientation flip
  // build new tris preserving winding
  const tr1 = mesh.tris[t1]!; const tr2 = mesh.tris[t2]!;
  void tr1; void tr2;
  mesh.tris[t1] = { a: u, b: c1, c: c2 };
  mesh.tris[t2] = { a: v, b: c2, c: c1 };
  return true;
}

function valenceDev(adj: Adjacency, v: number): number { return Math.abs(adj.vertNeighbors[v]!.length - 6); }
function valenceDevAfterFlip(adj: Adjacency, u: number, v: number, c1: number, c2: number): number {
  // after flip: u,v lose one neighbor; c1,c2 gain one
  const du = Math.max(0, adj.vertNeighbors[u]!.length - 1); const dv = Math.max(0, adj.vertNeighbors[v]!.length - 1);
  const d1 = adj.vertNeighbors[c1]!.length + 1; const d2 = adj.vertNeighbors[c2]!.length + 1;
  return Math.abs(du - 6) + Math.abs(dv - 6) + Math.abs(d1 - 6) + Math.abs(d2 - 6);
}

function countAlive(a: boolean[]): number { let n = 0; for (const x of a) if (x) n++; return n; }

/** rebuild a clean RemeshMesh dropping dead verts/tris + degenerate. */
export function compact(mesh: RemeshMesh, state: RemeshState): RemeshMesh {
  const remap = new Array<number>(mesh.verts.length).fill(-1);
  const verts: RemeshVertex[] = [];
  for (let i = 0; i < mesh.verts.length; i++) { if (state.aliveVert[i]) { remap[i] = verts.length; verts.push({ p: mesh.verts[i]!.p.clone() }); } }
  const tris: RemeshTri[] = [];
  for (let t = 0; t < mesh.tris.length; t++) {
    if (!state.aliveTri[t]) continue;
    const tr = mesh.tris[t]!;
    const a = remap[tr.a]!; const b = remap[tr.b]!; const c = remap[tr.c]!;
    if (a < 0 || b < 0 || c < 0 || a === b || b === c || a === c) continue;
    tris.push({ a, b, c });
  }
  return { verts, tris };
}

// ---------------- tangential relaxation + projection ----------------

const RELAX_ALPHA = 0.5;

function vertexNormal(mesh: RemeshMesh, adj: Adjacency, v: number): THREE.Vector3 {
  const acc = new THREE.Vector3();
  for (const t of adj.vertTris[v]!) {
    const tr = mesh.tris[t]!;
    acc.add(triNormal(mesh.verts[tr.a]!.p, mesh.verts[tr.b]!.p, mesh.verts[tr.c]!.p));
  }
  if (acc.lengthSq() < 1e-20) acc.set(0, 1, 0); else acc.normalize();
  return acc;
}

/** `v' = v + α(I−nnᵀ)(c−v)`; optional projection to original `TriangleBVH`. skip boundary. */
export function tangentialRelax(mesh: RemeshMesh, adj: Adjacency, projectBvh: TriangleBVH | null, project: boolean): void {
  void 0;
  const snapshot = mesh.verts.map((v) => v.p.clone());
  // recompute adjacency on snapshot for centroids
  for (let v = 0; v < mesh.verts.length; v++) {
    if (adj.boundaryVert[v]) continue; // preserve open-mesh boundary
    const nbs = adj.vertNeighbors[v]!; if (nbs.length === 0) continue;
    const c = new THREE.Vector3();
    for (const nb of nbs) c.add(snapshot[nb]!);
    c.multiplyScalar(1 / nbs.length);
    const n = vertexNormal(mesh, adj, v);
    const delta = c.sub(snapshot[v]!); // (c - v)
    // project out normal component: (I - n n^T) delta
    const tang = delta.clone().sub(n.clone().multiplyScalar(n.dot(delta)));
    const np = snapshot[v]!.clone().add(tang.multiplyScalar(RELAX_ALPHA));
    // project back onto original surface
    if (project && projectBvh) { const proj = closestPointOnTriangleBvh(np, projectBvh); mesh.verts[v]!.p.copy(proj); }
    else mesh.verts[v]!.p.copy(np);
  }
}

// ---------------- mesh I/O ----------------

export function meshToRemesh(g: THREE.BufferGeometry): RemeshMesh {
  const pos = g.getAttribute('position'); const idx = g.getIndex();
  const verts: RemeshVertex[] = [];
  for (let i = 0; i < (pos?.count ?? 0); i++) verts.push({ p: new THREE.Vector3(pos!.getX(i), pos!.getY(i), pos!.getZ(i)) });
  const tris: RemeshTri[] = [];
  if (idx) { for (let i = 0; i + 2 < idx.count; i += 3) tris.push({ a: idx.getX(i), b: idx.getX(i + 1), c: idx.getX(i + 2) }); }
  else { for (let i = 0; i + 2 < (pos?.count ?? 0); i += 3) tris.push({ a: i, b: i + 1, c: i + 2 }); }
  return { verts, tris };
}

export function remeshToGeometry(mesh: RemeshMesh): THREE.BufferGeometry {
  const pos: number[] = []; for (const v of mesh.verts) pos.push(v.p.x, v.p.y, v.p.z);
  const idx: number[] = []; for (const t of mesh.tris) idx.push(t.a, t.b, t.c);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx); recompute(g); return g;
}

/** build a local `TriangleBVH` from a BufferGeometry (identity world matrix). */
export function localTriangleBvh(g: THREE.BufferGeometry): TriangleBVH {
  const pos = g.getAttribute('position'); const idx = g.getIndex(); const tris: WorldTri[] = [];
  const at = (i: number): THREE.Vector3 => new THREE.Vector3(pos!.getX(i), pos!.getY(i), pos!.getZ(i));
  const N = idx ? idx.count : (pos?.count ?? 0);
  for (let i = 0; i + 2 < N; i += 3) {
    const ia = idx ? idx.getX(i) : i; const ib = idx ? idx.getX(i + 1) : i + 1; const ic = idx ? idx.getX(i + 2) : i + 2;
    tris.push({ a: at(ia), b: at(ib), c: at(ic) });
  }
  return buildTriangleBVH(tris);
}

// ---------------- Botsch-Kobbelt isotropic remesh ----------------

export interface IsotropicOpts { targetLength: number; iterations?: number; project?: boolean; line?: number; }

/**
 * `remesh mode:isotropic`. Botsch-Kobbelt incremental isotropic remeshing.
 * Repeated passes: split `>4/3L`, collapse `<4/5L` (link condition), valence flip, tangential relax + project.
 */
export function remeshIsotropic(g: THREE.BufferGeometry, opts: IsotropicOpts): THREE.BufferGeometry {
  const L = opts.targetLength; const line = opts.line ?? 0;
  if (!(L > 1e-9)) throw new DslError(`remesh targetLength must be > 0, got ${L}`, line, 1, 'semantic');
  const iterations = Math.max(1, Math.floor(opts.iterations ?? 4));
  const project = opts.project ?? true;
  const baseBvh = project ? localTriangleBvh(g) : null; // original surface for projection
  let mesh = weldRemeshMesh(meshToRemesh(g));
  const state = makeState(mesh);
  const maxTri = MAX_TRIS_PER_NODE;
  const splitThresh = (4 / 3) * L; const collapseThresh = (4 / 5) * L;

  for (let it = 0; it < iterations; it++) {
    // ---- (1) SPLIT long edges: one O(N) sweep, no per-edge adjacency rebuild ----
    {
      const adj = rebuildAdjacency(mesh, state);
      const marked = new Set<string>();
      for (const e of adj.edges) {
        if (e.tris.length < 1) continue;
        if (!state.aliveVert[e.u] || !state.aliveVert[e.v]) continue;
        if (mesh.verts[e.u]!.p.distanceTo(mesh.verts[e.v]!.p) > splitThresh) marked.add(edgeKey(e.u, e.v));
      }
      if (marked.size > 0) subdivideMarkedEdges(mesh, state, marked, maxTri, line, 'throw');
    }
    // ---- (2) COLLAPSE short edges: one snapshot, touched-vertex guard (no stale adj) ----
    {
      const adj = rebuildAdjacency(mesh, state);
      const touched = new Array<boolean>(mesh.verts.length).fill(false);
      const candidates = adj.edges
        .filter((e) => e.tris.length === 2 && mesh.verts[e.u]!.p.distanceTo(mesh.verts[e.v]!.p) < collapseThresh)
        .map((e) => edgeKey(e.u, e.v));
      candidates.sort();
      for (const k of candidates) {
        const id = adj.edgeMap.get(k); if (id === undefined) continue;
        const e = adj.edges[id]!; const u = e.u; const v = e.v;
        if (!state.aliveVert[u] || !state.aliveVert[v]) continue;
        if (touched[u] || touched[v]) continue;
        let near = false;
        for (const x of adj.vertNeighbors[u]!) if (touched[x]) { near = true; break; }
        if (!near) for (const x of adj.vertNeighbors[v]!) if (touched[x]) { near = true; break; }
        if (near) continue;
        if (mesh.verts[u]!.p.distanceTo(mesh.verts[v]!.p) >= collapseThresh) continue;
        if (!linkCondition(adj, u, v, true)) continue;
        if (collapseEdge(mesh, state, adj, u, v, line)) {
          touched[u] = true; touched[v] = true;
          for (const x of adj.vertNeighbors[u]!) touched[x] = true;
          for (const x of adj.vertNeighbors[v]!) touched[x] = true;
        }
      }
    }
    // ---- (3) FLIP valence: one snapshot, touched-vertex guard ----
    {
      const adj = rebuildAdjacency(mesh, state);
      const touched = new Array<boolean>(mesh.verts.length).fill(false);
      const candidates = adj.edges.filter((e) => e.tris.length === 2).map((e) => edgeKey(e.u, e.v)); candidates.sort();
      for (const k of candidates) {
        const id = adj.edgeMap.get(k); if (id === undefined) continue;
        const e = adj.edges[id]!; const u = e.u; const v = e.v;
        if (!state.aliveVert[u] || !state.aliveVert[v]) continue;
        if (adj.boundaryVert[u] || adj.boundaryVert[v]) continue;
        const c1 = e.opp[0]!; const c2 = e.opp[1]!;
        if (touched[u] || touched[v] || touched[c1] || touched[c2]) continue;
        if (flipEdge(mesh, state, adj, u, v, true)) { touched[u] = true; touched[v] = true; touched[c1] = true; touched[c2] = true; }
      }
    }
    // ---- (4) TANGENTIAL RELAX + PROJECT ----
    {
      const adj = rebuildAdjacency(mesh, state);
      tangentialRelax(mesh, adj, baseBvh, project);
    }
  }

  mesh = compact(mesh, state);
  const out = remeshToGeometry(mesh);
  if (triangleCount(out) > maxTri) throw new DslError(`remesh exceeds MAX_TRIS_PER_NODE=${maxTri}`, line, 1, 'semantic');
  return out;
}

/** weld co-located vertices (quantized `1e-5`) + remap; drop degenerate. */
export function weldRemeshMesh(mesh: RemeshMesh): RemeshMesh {
  const Q = 1e-5; const key = (p: THREE.Vector3): string => `${Math.round(p.x / Q)},${Math.round(p.y / Q)},${Math.round(p.z / Q)}`;
  const map = new Map<string, number>(); const verts: RemeshVertex[] = []; const remap = new Array<number>(mesh.verts.length).fill(-1);
  for (let i = 0; i < mesh.verts.length; i++) { const k = key(mesh.verts[i]!.p); let id = map.get(k); if (id === undefined) { id = verts.length; map.set(k, id); verts.push({ p: mesh.verts[i]!.p.clone() }); } remap[i] = id; }
  const tris: RemeshTri[] = []; for (const t of mesh.tris) { const a = remap[t.a]!; const b = remap[t.b]!; const c = remap[t.c]!; if (a === b || b === c || a === c) continue; tris.push({ a, b, c }); }
  return { verts, tris };
}

// ---------------- Blender voxel remesh + multi-mesh welding ----------------

export interface VoxelRemeshOpts { voxelSize: number; smoothIters?: number; line?: number; /** B3D v5.6e organic smooth blend `k`. */ smooth?: number; }

/** `remesh mode:voxel`. combined union SDF + Dual Surface Nets + Taubin; one watertight mesh. */
export function remeshVoxel(triSets: WorldTri[][], opts: VoxelRemeshOpts): THREE.BufferGeometry {
  const s = opts.voxelSize; const line = opts.line ?? 0;
  if (!(s > 1e-9)) throw new DslError(`remesh voxelSize must be > 0, got ${s}`, line, 1, 'semantic');
  // per-mesh BVH
  const bvhs = triSets.filter((t) => t.length > 0).map((t) => buildTriangleBVH(t));
  if (bvhs.length === 0) throw new DslError(`remesh voxel: no input triangles`, line, 1, 'semantic');
  // organic smooth blending: smin across per-mesh signed distances when smooth > 0
  const smooth = Math.max(0, opts.smooth ?? 0);
  // combined union SDF
  const unionSdf = (p: THREE.Vector3): number => {
    let best = Infinity;
    for (const bvh of bvhs) {
      const d = signedDistBvh(p, bvh);
      if (best === Infinity) best = d;
      else best = smooth > 0 ? smin(best, d, smooth) : Math.min(best, d);
    }
    return best === Infinity ? s : best;
  };
  // bounds
  let minx = Infinity; let miny = Infinity; let minz = Infinity; let maxx = -Infinity; let maxy = -Infinity; let maxz = -Infinity;
  for (const ts of triSets) for (const t of ts) for (const v of [t.a, t.b, t.c]) {
    if (v.x < minx) minx = v.x; if (v.x > maxx) maxx = v.x;
    if (v.y < miny) miny = v.y; if (v.y > maxy) maxy = v.y;
    if (v.z < minz) minz = v.z; if (v.z > maxz) maxz = v.z;
  }
  const aabb: SdfAABB = { min: [minx, miny, minz], max: [maxx, maxy, maxz] };
  const p = new THREE.Vector3();
  return extractSurfaceNets((q) => { p.set(q[0], q[1], q[2]); return unionSdf(p); }, aabb, {
    voxelSize: s, padding: 2 * s + smooth, smoothK: smooth, smoothIters: opts.smoothIters ?? 3, line,
  }, line);
}

function signedDistBvh(p: THREE.Vector3, bvh: TriangleBVH): number {
  // reuse meshQuery signed distance
  return signedDist(p, bvh);
}

// local import to avoid cycle noise
import { signedDistanceToMeshBvh } from './meshQuery';
function signedDist(p: THREE.Vector3, bvh: TriangleBVH): number { return signedDistanceToMeshBvh(p, bvh); }

// re-export trisAABB usage
void trisAABB;

// ---------------- Dyntopo local refinement ----------------

export type DyntopoMethod = 'subdivide' | 'collapse' | 'subdivide_collapse';
export type DyntopoMode = 'constant' | 'brush';
export interface DyntopoState {
  enable: boolean; method: DyntopoMethod; mode: DyntopoMode; detail: number; resolution?: number;
}

export const DYNTOPO_DEFAULT_DETAIL = 0.05;
export const DYNTOPO_MIN_L = 1e-4;

/** target edge length `L`. mode:brush `L=detail*brushRadius`; mode:constant `L=detail` or `1/resolution`. clamp `>=1e-4`. */
export function dyntopoTargetLength(state: DyntopoState, brushRadius: number): number {
  let L: number;
  if (state.mode === 'brush') L = state.detail * brushRadius;
  else if (state.resolution !== undefined && state.resolution > 0) L = 1 / state.resolution;
  else L = state.detail;
  if (!Number.isFinite(L) || L < DYNTOPO_MIN_L) L = DYNTOPO_MIN_L;
  return L;
}

/**
 * **Dyntopo local Botsch-Kobbelt refinement** restricted strictly to triangles/edges intersecting
 * brush sphere `dist <= brushRadius * 1.25`. `method` subdivide|collapse|subdivide_collapse.
 * enforce link condition + `MAX_TRIS_PER_NODE`. Mutates `g` in place; recompute.
 */
export function refineLocalBotschKobbelt(g: THREE.BufferGeometry, brushCenter: THREE.Vector3, brushRadius: number, L: number, method: DyntopoMethod, line = 0): void {
  // Bounded local Botsch-Kobbelt. Every pass is a single O(N) sweep on one adjacency snapshot;
  // hard sweep/iteration caps + `MAX_TRIS_PER_NODE` guarantee termination.
  const reach = brushRadius * 1.25;
  // seam-safe welding (quantized 1e-5) so UV/hard-edge seams aren't torn as open boundaries
  let mesh = weldRemeshMesh(meshToRemesh(g));
  // nothing to refine on an empty/degenerate mesh; leave `g` untouched
  if (mesh.tris.length === 0) return;
  const state = makeState(mesh);
  const maxTri = Math.min(MAX_TRIS_PER_NODE, Math.max(64, mesh.tris.length * 8 + 1024));
  const splitThresh = (4 / 3) * L; const collapseThresh = (4 / 5) * L;

  const edgeIntersectsSphere = (u: number, v: number): boolean => {
    const a = mesh.verts[u]!.p; const b = mesh.verts[v]!.p;
    return pointSegDistSqToPoint(brushCenter, a, b) <= reach * reach;
  };

  // SPLIT: bounded O(N) sweeps; each sweep halves the long edges in the brush sphere.
  if (method === 'subdivide' || method === 'subdivide_collapse') {
    for (let sweep = 0; sweep < 12; sweep++) {
      const adj = rebuildAdjacency(mesh, state);
      const marked = new Set<string>();
      for (const e of adj.edges) {
        if (e.tris.length < 1) continue;
        if (!state.aliveVert[e.u] || !state.aliveVert[e.v]) continue;
        if (!edgeIntersectsSphere(e.u, e.v)) continue;
        if (mesh.verts[e.u]!.p.distanceTo(mesh.verts[e.v]!.p) > splitThresh) marked.add(edgeKey(e.u, e.v));
      }
      if (marked.size === 0) break;
      if (subdivideMarkedEdges(mesh, state, marked, maxTri, line, 'stop') <= 0) break;
    }
  }

  // COLLAPSE: max 2 O(N) sub-passes with touched-vertex guard.
  if (method === 'collapse' || method === 'subdivide_collapse') {
    for (let pass = 0; pass < 2; pass++) {
      const adj = rebuildAdjacency(mesh, state);
      const touched = new Array<boolean>(mesh.verts.length).fill(false);
      const candidates = adj.edges
        .filter((e) => e.tris.length === 2 && edgeIntersectsSphere(e.u, e.v) && mesh.verts[e.u]!.p.distanceTo(mesh.verts[e.v]!.p) < collapseThresh)
        .map((e) => edgeKey(e.u, e.v));
      candidates.sort();
      let any = false;
      for (const k of candidates) {
        const id = adj.edgeMap.get(k); if (id === undefined) continue;
        const e = adj.edges[id]!; const u = e.u; const v = e.v;
        if (!state.aliveVert[u] || !state.aliveVert[v]) continue;
        if (touched[u] || touched[v]) continue;
        let near = false;
        for (const x of adj.vertNeighbors[u]!) if (touched[x]) { near = true; break; }
        if (!near) for (const x of adj.vertNeighbors[v]!) if (touched[x]) { near = true; break; }
        if (near) continue;
        if (mesh.verts[u]!.p.distanceTo(mesh.verts[v]!.p) >= collapseThresh) continue;
        if (!linkCondition(adj, u, v, true)) continue;
        if (collapseEdge(mesh, state, adj, u, v, line)) {
          any = true;
          touched[u] = true; touched[v] = true;
          for (const x of adj.vertNeighbors[u]!) touched[x] = true;
          for (const x of adj.vertNeighbors[v]!) touched[x] = true;
        }
      }
      if (!any) break;
    }
  }

  // LOCAL VALENCE FLIPS: one O(N) sweep with touched-vertex guard.
  if (method === 'subdivide_collapse') {
    const adj = rebuildAdjacency(mesh, state);
    const touched = new Array<boolean>(mesh.verts.length).fill(false);
    const candidates = adj.edges.filter((e) => e.tris.length === 2 && edgeIntersectsSphere(e.u, e.v)).map((e) => edgeKey(e.u, e.v)); candidates.sort();
    for (const k of candidates) {
      const id = adj.edgeMap.get(k); if (id === undefined) continue;
      const e = adj.edges[id]!; const u = e.u; const v = e.v;
      if (!state.aliveVert[u] || !state.aliveVert[v]) continue;
      if (adj.boundaryVert[u] || adj.boundaryVert[v]) continue;
      const c1 = e.opp[0]!; const c2 = e.opp[1]!;
      if (touched[u] || touched[v] || touched[c1] || touched[c2]) continue;
      if (flipEdge(mesh, state, adj, u, v, true)) { touched[u] = true; touched[v] = true; touched[c1] = true; touched[c2] = true; }
    }
  }

  mesh = compact(mesh, state);
  // rebuild geometry in place
  const out = remeshToGeometry(mesh);
  g.copy(out); recompute(g); out.dispose();
}

function pointSegDistSqToPoint(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const abx = b.x - a.x; const aby = b.y - a.y; const abz = b.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 0 ? ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2 : 0;
  if (t < 0) t = 0; if (t > 1) t = 1;
  const cx = a.x + abx * t; const cy = a.y + aby * t; const cz = a.z + abz * t;
  const dx = p.x - cx; const dy = p.y - cy; const dz = p.z - cz;
  return dx * dx + dy * dy + dz * dz;
}

/** dyntopo flood / remesh isotropic equivalent over whole mesh. */
export function dyntopoFlood(g: THREE.BufferGeometry, state: DyntopoState, line = 0): THREE.BufferGeometry {
  const L = dyntopoTargetLength(state, 1);
  // whole mesh reach
  const bb = new THREE.Box3().setFromBufferAttribute(g.getAttribute('position') as THREE.BufferAttribute);
  const center = bb.getCenter(new THREE.Vector3());
  const radius = bb.getSize(new THREE.Vector3()).length() || 1;
  const out = remeshIsotropic(g, { targetLength: L, iterations: 4, project: true, line });
  void center; void radius;
  return out;
}

void triCentroid;
export type { Tri };
