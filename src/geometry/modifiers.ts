import * as THREE from 'three';
import { DslError } from '../dsl/errors';
import type { DeformType } from '../dsl/ast';

export const MAX_TRIS_PER_NODE = 150_000;
export const COLOCATED_EPSILON = 1e-5;

export type DeformAxis = 'x' | 'y' | 'z';
/**
 * B3D v1-v5 `push|pull|smooth|pinch` + B3D v5.5 Blender-style brushes
 * `draw|inflate|clay|crease|flatten|grab|snake_hook`. Superset; existing unchanged.
 */
export type SculptMode =
  | 'push' | 'pull' | 'smooth' | 'pinch'
  | 'draw' | 'inflate' | 'clay' | 'crease' | 'flatten' | 'grab' | 'snake_hook';
export type Falloff = 'smooth' | 'linear';

// ---------------- geometry basics ----------------

export function triangleCount(g: THREE.BufferGeometry): number {
  const idx = g.getIndex();
  if (idx) return idx.count / 3;
  const pos = g.getAttribute('position');
  return pos ? pos.count / 3 : 0;
}

export function cloneGeometry(g: THREE.BufferGeometry): THREE.BufferGeometry { return g.clone(); }

function posArray(g: THREE.BufferGeometry): Float32Array {
  const a = g.getAttribute('position');
  return (a ? (a.array as Float32Array) : new Float32Array());
}

export function recompute(g: THREE.BufferGeometry): void {
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  const pos = g.getAttribute('position'); if (pos) pos.needsUpdate = true;
  const norm = g.getAttribute('normal'); if (norm) norm.needsUpdate = true;
}

// ---------------- co-located vertex grouping ----------------

interface Group { indices: number[]; }
interface Grouping { groups: Group[]; groupOf: number[]; }

const Q = COLOCATED_EPSILON;
function keyOf(x: number, y: number, z: number): string {
  return `${Math.round(x / Q)},${Math.round(y / Q)},${Math.round(z / Q)}`;
}

/** Group vertex indices whose positions are equal within COLOCATED_EPSILON. */
export function groupColocated(positions: ArrayLike<number>): Grouping {
  const count = Math.floor(positions.length / 3);
  const map = new Map<string, number>();
  const groups: Group[] = [];
  const groupOf = new Array<number>(count).fill(0);
  for (let i = 0; i < count; i++) {
    const k = keyOf(positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!);
    let gi = map.get(k);
    if (gi === undefined) { gi = groups.length; map.set(k, gi); groups.push({ indices: [] }); }
    groups[gi]!.indices.push(i);
    groupOf[i] = gi;
  }
  return { groups, groupOf };
}

function groupCenter(positions: ArrayLike<number>, g: Group): THREE.Vector3 {
  const c = new THREE.Vector3();
  for (const i of g.indices) c.add(new THREE.Vector3(positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!));
  c.multiplyScalar(1 / g.indices.length);
  return c;
}

function forEachTriangle(g: THREE.BufferGeometry, cb: (a: number, b: number, c: number) => void): void {
  const idx = g.getIndex();
  const pos = g.getAttribute('position');
  const vertexCount = pos ? pos.count : 0;
  if (idx) {
    for (let i = 0; i + 2 < idx.count; i += 3) cb(idx.getX(i), idx.getX(i + 1), idx.getX(i + 2));
  } else {
    for (let i = 0; i + 2 < vertexCount; i += 3) cb(i, i + 1, i + 2);
  }
}

/** Adjacency between co-located groups (neighbor group ids). */
function buildAdjacency(g: THREE.BufferGeometry, grouping: Grouping): Set<number>[] {
  const adj: Set<number>[] = grouping.groups.map(() => new Set<number>());
  const link = (a: number, b: number): void => { if (a !== b) { adj[a]!.add(b); adj[b]!.add(a); } };
  forEachTriangle(g, (a, b, c) => {
    const ga = grouping.groupOf[a]!; const gb = grouping.groupOf[b]!; const gc = grouping.groupOf[c]!;
    link(ga, gb); link(gb, gc); link(gc, ga);
  });
  return adj;
}

// ---------------- subdivide ----------------

/** Midpoint subdivision on welded topology. level 1..3. Caps at MAX_TRIS_PER_NODE. */
export function subdivide(g: THREE.BufferGeometry, level: number, line: number): THREE.BufferGeometry {
  const lvl = Math.floor(level);
  if (lvl < 1 || lvl > 3) throw new DslError(`subdivide level must be 1..3, got ${level}`, line, 1, 'semantic');
  let current = weldedCopy(g);
  for (let s = 0; s < lvl; s++) {
    const predicted = triangleCount(current) * 4;
    if (predicted > MAX_TRIS_PER_NODE) {
      throw new DslError(`subdivide would exceed triangle cap (${MAX_TRIS_PER_NODE}); got ${predicted}`, line, 1, 'semantic');
    }
    current = midpointSplit(current);
    if (triangleCount(current) > MAX_TRIS_PER_NODE) {
      throw new DslError(`subdivide exceeds triangle cap (${MAX_TRIS_PER_NODE})`, line, 1, 'semantic');
    }
  }
  recompute(current);
  return current;
}

function weldedCopy(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = posArray(g);
  const vertexCount = Math.floor(pos.length / 3);
  const keyToIdx = new Map<string, number>();
  const outPos: number[] = [];
  const remap = new Array<number>(vertexCount).fill(0);
  for (let i = 0; i < vertexCount; i++) {
    const x = pos[i * 3]!; const y = pos[i * 3 + 1]!; const z = pos[i * 3 + 2]!;
    const k = keyOf(x, y, z);
    let idx = keyToIdx.get(k);
    if (idx === undefined) { idx = outPos.length / 3; keyToIdx.set(k, idx); outPos.push(x, y, z); }
    remap[i] = idx;
  }
  const outIdx: number[] = [];
  forEachTriangle(g, (a, b, c) => { outIdx.push(remap[a]!, remap[b]!, remap[c]!); });
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  out.setIndex(outIdx);
  return out;
}

function midpointSplit(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = posArray(g);
  const outPos: number[] = [...pos];
  const keyToIdx = new Map<string, number>();
  // seed existing vertices keys
  for (let i = 0; i < outPos.length / 3; i++) keyToIdx.set(keyOf(outPos[i * 3]!, outPos[i * 3 + 1]!, outPos[i * 3 + 2]!), i);
  const outIdx: number[] = [];

  const midpoint = (a: number, b: number): number => {
    const ax = pos[a * 3]!; const ay = pos[a * 3 + 1]!; const az = pos[a * 3 + 2]!;
    const bx = pos[b * 3]!; const by = pos[b * 3 + 1]!; const bz = pos[b * 3 + 2]!;
    const mx = (ax + bx) / 2; const my = (ay + by) / 2; const mz = (az + bz) / 2;
    const k = keyOf(mx, my, mz);
    let idx = keyToIdx.get(k);
    if (idx === undefined) { idx = outPos.length / 3; keyToIdx.set(k, idx); outPos.push(mx, my, mz); }
    return idx;
  };

  forEachTriangle(g, (a, b, c) => {
    const ab = midpoint(a, b); const bc = midpoint(b, c); const ca = midpoint(c, a);
    outIdx.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
  });

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  out.setIndex(outIdx);
  return out;
}

// ---------------- sculpt ----------------

export type SymmetryAxis = 'x' | 'y' | 'z';
export interface SculptOpts {
  mode: SculptMode; at: THREE.Vector3; radius: number; strength: number; falloff: Falloff;
  /** B3D v5.5 grab/snake_hook direction; `dir:vec3|dx,dy,dz`. */
  dir?: THREE.Vector3;
  /** B3D v5.5 symmetry mirror plane local `x=0`/`y=0`/`z=0`. */
  symmetry?: SymmetryAxis;
  /** B3D v5.6e anti-overshoot: cap per-group displacement to `radius*0.75` + pinch toward `at`. default true. */
  clamp?: boolean;
}

interface BrushInstance { at: THREE.Vector3; dir?: THREE.Vector3; }

export function applySculpt(g: THREE.BufferGeometry, opts: SculptOpts): number {
  g.computeVertexNormals();
  const positions = posArray(g);
  const grouping = groupColocated(positions);
  const adjacency = buildAdjacency(g, grouping);
  const snapshot = new Float32Array(positions);
  const normalsAttr = g.getAttribute('normal');
  const normals = normalsAttr ? (normalsAttr.array as Float32Array) : new Float32Array(positions.length);
  const groupCount = grouping.groups.length;

  const groupNormal = (gi: number): THREE.Vector3 => {
    const acc = new THREE.Vector3();
    for (const i of grouping.groups[gi]!.indices) acc.add(new THREE.Vector3(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!));
    if (acc.lengthSq() < 1e-20) acc.set(0, 1, 0);
    return acc.normalize();
  };

  // accumulated per-group displacement (read snapshot; apply once) -> symmetry-safe
  const accX = new Float32Array(groupCount);
  const accY = new Float32Array(groupCount);
  const accZ = new Float32Array(groupCount);

  // brush instances: primary + symmetry-mirrored (mirror plane local axis=0)
  const instances: BrushInstance[] = [{ at: opts.at.clone(), ...(opts.dir ? { dir: opts.dir.clone() } : {}) }];
  if (opts.symmetry) {
    const mirrored = mirrorPoint(opts.at.clone(), opts.symmetry);
    const mDir = opts.dir ? mirrorVecDir(opts.dir.clone(), opts.symmetry) : undefined;
    instances.push({ at: mirrored, ...(mDir ? { dir: mDir } : {}) });
  }

  const isNewBrush =
    opts.mode === 'draw' || opts.mode === 'inflate' || opts.mode === 'clay' ||
    opts.mode === 'crease' || opts.mode === 'flatten' || opts.mode === 'grab' || opts.mode === 'snake_hook';

  for (const inst of instances) {
    // pre-scan affected groups for weighted average normal `n̄` + weighted avg position `c*`
    let wSum = 0; let cxSum = 0; let cySum = 0; let czSum = 0;
    const nAcc = new THREE.Vector3();
    const affected: Array<{ gi: number; w: number; center: THREE.Vector3; N: THREE.Vector3 }> = [];
    for (let gi = 0; gi < groupCount; gi++) {
      const grp = grouping.groups[gi]!;
      const center = groupCenter(snapshot, grp);
      const dist = center.distanceTo(inst.at);
      if (dist > opts.radius) continue;
      const t = clamp01(dist / opts.radius);
      const fall = opts.falloff === 'smooth' ? 1 - smoothstep(t) : 1 - t;
      const w = fall; // falloff weight (without strength); W=w*strength applied later
      const N = groupNormal(gi);
      affected.push({ gi, w, center, N });
      wSum += w; cxSum += w * center.x; cySum += w * center.y; czSum += w * center.z;
      nAcc.add(N.clone().multiplyScalar(w));
    }
    const cStar = new THREE.Vector3(wSum > 1e-12 ? cxSum / wSum : 0, wSum > 1e-12 ? cySum / wSum : 0, wSum > 1e-12 ? czSum / wSum : 0);
    const nBar = nAcc.lengthSq() < 1e-20 ? new THREE.Vector3(0, 1, 0) : nAcc.normalize();

    for (const { gi, w, center, N } of affected) {
      const W = w * opts.strength; // falloff * strength
      if (Math.abs(W) < 1e-12 && !isNewBrush) continue;
      const mode = opts.mode;
      let dx = 0; let dy = 0; let dz = 0;
      if (mode === 'push') { const d = N.clone().multiplyScalar(-W); dx = d.x; dy = d.y; dz = d.z; }
      else if (mode === 'pull') { const d = N.clone().multiplyScalar(W); dx = d.x; dy = d.y; dz = d.z; }
      else if (mode === 'pinch') {
        const d = inst.at.clone().sub(center); const distToCenter = d.length(); if (distToCenter < 1e-10) { d.set(0, 0, 0); } else d.normalize(); d.multiplyScalar(W);
        // anti-overshoot: never move past `inst.at` (<= center.distanceTo(inst.at)); independent of `clamp`
        const maxMove = distToCenter; if (d.length() > maxMove && d.length() > 1e-12) d.setLength(maxMove);
        dx = d.x; dy = d.y; dz = d.z;
      } else if (mode === 'smooth') {
        const avg = averageNeighborCenter(snapshot, grouping, adjacency, gi);
        const d = avg.sub(center).multiplyScalar(W); dx = d.x; dy = d.y; dz = d.z;
      } else if (mode === 'draw') { const d = nBar.clone().multiplyScalar(W); dx = d.x; dy = d.y; dz = d.z; }
      else if (mode === 'inflate') { const d = N.clone().multiplyScalar(W); dx = d.x; dy = d.y; dz = d.z; }
      else if (mode === 'clay') {
        // Δ = n̄ * (strength - s) * w ; s = dot(n̄, c - c*) ; -> toward c* + n̄*strength as w->1, decays as w->0
        const s = nBar.dot(center.clone().sub(cStar));
        const k = (opts.strength - s) * w;
        const d = nBar.clone().multiplyScalar(k); dx = d.x; dy = d.y; dz = d.z;
      } else if (mode === 'crease') {
        // lateral pinch toward stroke center/tangent + deep inward -normal + subtle flanking lip
        let pinch = inst.at.clone().sub(center); if (pinch.lengthSq() < 1e-20) pinch.set(0, 0, 0); else pinch.normalize();
        // tangent (`dir`/curve tangent): project it OUT; pinch perpendicular toward the stroke ridge
        if (inst.dir && inst.dir.lengthSq() > 1e-12) {
          const tAxis = inst.dir.clone().normalize();
          const toCenter = inst.at.clone().sub(center);
          pinch = toCenter.clone().sub(tAxis.clone().multiplyScalar(toCenter.dot(tAxis)));
          if (pinch.lengthSq() < 1e-20) pinch.set(0, 0, 0); else pinch.normalize();
        }
        const t = clamp01(center.distanceTo(inst.at) / opts.radius);
        const lip = 0.25 * W * 4 * t * (1 - t);
        const d = pinch.multiplyScalar(W).add(N.clone().multiplyScalar(-W)).add(N.clone().multiplyScalar(lip));
        dx = d.x; dy = d.y; dz = d.z;
      } else if (mode === 'flatten') {
        // Δ = n̄ * (-s) * clamp(W, 0, 1) ; s = dot(n̄, c - c*)
        const s = nBar.dot(center.clone().sub(cStar));
        const kk = -s * clamp(W, 0, 1);
        const d = nBar.clone().multiplyScalar(kk); dx = d.x; dy = d.y; dz = d.z;
      } else if (mode === 'grab' || mode === 'snake_hook') {
        const dir = inst.dir ?? new THREE.Vector3(0, 0, 0);
        const d = dir.clone().multiplyScalar(W); dx = d.x; dy = d.y; dz = d.z;
      }
      accX[gi] = accX[gi]! + dx; accY[gi] = accY[gi]! + dy; accZ[gi] = accZ[gi]! + dz;
    }
  }

  // apply accumulated deltas once (snapshot-based; seam-safe)
  // B3D v5.6e anti-overshoot: cap per-group displacement to `radius*0.75` isotropically
  const clampEnabled = opts.clamp !== false;
  const cap = opts.radius * 0.75;
  for (let gi = 0; gi < groupCount; gi++) {
    let dx = accX[gi]!; let dy = accY[gi]!; let dz = accZ[gi]!;
    if (dx === 0 && dy === 0 && dz === 0) continue;
    if (clampEnabled) {
      const mag = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (mag > cap && mag > 1e-12) { const s = cap / mag; dx *= s; dy *= s; dz *= s; }
    }
    const grp = grouping.groups[gi]!;
    const delta = new THREE.Vector3(dx, dy, dz);
    applyDelta(positions, grp, delta);
  }
  recompute(g);
  // count raw vertices whose position actually changed
  let moved = 0;
  for (let i = 0; i < positions.length; i += 3) {
    if (Math.abs(positions[i]! - snapshot[i]!) > 1e-12 ||
        Math.abs(positions[i + 1]! - snapshot[i + 1]!) > 1e-12 ||
        Math.abs(positions[i + 2]! - snapshot[i + 2]!) > 1e-12) moved++;
  }
  return moved;
}

function clamp(x: number, lo: number, hi: number): number { return x < lo ? lo : x > hi ? hi : x; }

/** B3D v5.5 symmetry: reflect a point across local `axis=0`. */
function mirrorPoint(p: THREE.Vector3, axis: SymmetryAxis): THREE.Vector3 {
  const out = p.clone();
  if (axis === 'x') out.x = -out.x; else if (axis === 'y') out.y = -out.y; else out.z = -out.z;
  return out;
}
/** B3D v5.5 symmetry: reflect a direction across local `axis=0`. */
function mirrorVecDir(d: THREE.Vector3, axis: SymmetryAxis): THREE.Vector3 {
  return mirrorPoint(d, axis);
}

function averageNeighborCenter(positions: ArrayLike<number>, grouping: Grouping, adjacency: Set<number>[], gi: number): THREE.Vector3 {
  const neighbors = adjacency[gi]!;
  const acc = new THREE.Vector3();
  if (neighbors.size === 0) return groupCenter(positions, grouping.groups[gi]!);
  for (const nb of neighbors) acc.add(groupCenter(positions, grouping.groups[nb]!));
  acc.multiplyScalar(1 / neighbors.size);
  return acc;
}

function applyDelta(positions: Float32Array, grp: Group, delta: THREE.Vector3): void {
  for (const i of grp.indices) {
    positions[i * 3] = positions[i * 3]! + delta.x;
    positions[i * 3 + 1] = positions[i * 3 + 1]! + delta.y;
    positions[i * 3 + 2] = positions[i * 3 + 2]! + delta.z;
  }
}

// ---------------- displace ----------------

export function applyDisplace(g: THREE.BufferGeometry, strength: number, scale: number, seed: number): void {
  g.computeVertexNormals();
  const positions = posArray(g);
  const grouping = groupColocated(positions);
  const normalsAttr = g.getAttribute('normal');
  const normals = normalsAttr ? (normalsAttr.array as Float32Array) : new Float32Array(positions.length);
  const snapshot = new Float32Array(positions);
  const seedOffset = hash3(seed * 1.7 + 11.3, seed * 0.3 - 5.1, seed * 2.9 + 3.7, 0) * 100;

  for (let gi = 0; gi < grouping.groups.length; gi++) {
    const grp = grouping.groups[gi]!;
    const center = groupCenter(snapshot, grp);
    // averaged group normal
    const acc = new THREE.Vector3();
    for (const i of grp.indices) acc.add(new THREE.Vector3(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!));
    if (acc.lengthSq() < 1e-20) acc.set(0, 1, 0); else acc.normalize();
    const n = valueNoise3(center.x * scale + seedOffset, center.y * scale + seedOffset, center.z * scale + seedOffset, seed);
    const delta = acc.multiplyScalar(strength * n);
    applyDelta(positions, grp, delta);
  }
  recompute(g);
}

// ---------------- smooth (Laplacian + B3D v5.5 Taubin) ----------------

export type SmoothMode = 'laplacian' | 'taubin';
/** Taubin λ (positive). */ export const TAUBIN_LAMBDA = 0.5;
/** Taubin μ (negative). */ export const TAUBIN_MU = -0.53;

/**
 * B3D v1 `applySmooth(g,n)` unchanged (`mode:'laplacian'`, λ=0.5). B3D v5.5 `mode:'taubin'`
 * applies alternating +λ / μ passes per iteration on welded co-located adjacency.
 */
export function applySmooth(g: THREE.BufferGeometry, iterations: number, mode: SmoothMode = 'laplacian', lambda = TAUBIN_LAMBDA, mu = TAUBIN_MU): void {
  if (mode === 'taubin') { applyTaubin(g, iterations, lambda, mu); return; }
  const iters = Math.max(0, Math.floor(iterations));
  if (iters === 0) return;
  const positions = posArray(g);
  const grouping = groupColocated(positions);
  const adjacency = buildAdjacency(g, grouping);
  const lapW = 0.5; // existing laplacian weight

  for (let it = 0; it < iters; it++) {
    const snapshot = new Float32Array(positions);
    for (let gi = 0; gi < grouping.groups.length; gi++) {
      const grp = grouping.groups[gi]!;
      const center = groupCenter(snapshot, grp);
      const avg = averageNeighborCenter(snapshot, grouping, adjacency, gi);
      const target = center.clone().lerp(avg, lapW);
      const delta = target.sub(center);
      applyDelta(positions, grp, delta);
    }
  }
  recompute(g);
}

/** `lap(v)=c(v)-v`, `c(v)=avg(N(v))`. */
function lapPass(positions: Float32Array, grouping: Grouping, adjacency: Set<number>[], weight: number): void {
  const snapshot = new Float32Array(positions);
  for (let gi = 0; gi < grouping.groups.length; gi++) {
    const grp = grouping.groups[gi]!;
    const center = groupCenter(snapshot, grp);
    const avg = averageNeighborCenter(snapshot, grouping, adjacency, gi);
    const delta = avg.sub(center).multiplyScalar(weight);
    applyDelta(positions, grp, delta);
  }
}

/**
 * B3D v5.5 Taubin λ|μ volume-preserving smoothing. Per iteration: `v += λ·lap(v)` then `v += μ·lap(v)`.
 * `λ=0.5, μ=-0.53`. Welded co-located adjacency (`groupColocated`,`COLOCATED_EPSILON`); seam-safe; hard edges kept.
 */
export function applyTaubin(g: THREE.BufferGeometry, iterations: number, lambda = TAUBIN_LAMBDA, mu = TAUBIN_MU): void {
  const iters = Math.max(0, Math.floor(iterations));
  if (iters === 0) { recompute(g); return; }
  const positions = posArray(g);
  const grouping = groupColocated(positions);
  const adjacency = buildAdjacency(g, grouping);
  for (let it = 0; it < iters; it++) {
    lapPass(positions, grouping, adjacency, lambda); // +λ
    lapPass(positions, grouping, adjacency, mu);     // μ
  }
  recompute(g);
}

// ---------------- deform ----------------

export function applyDeform(g: THREE.BufferGeometry, type: DeformType, axis: DeformAxis, amount: number, dir?: DeformAxis): void {
  const positions = posArray(g);
  const a = axisIndex(axis);
  // bounds along axis
  let min = Infinity; let max = -Infinity;
  for (let i = 0; i < positions.length; i += 3) { const v = positions[i + a]!; if (v < min) min = v; if (v > max) max = v; }
  const L = max - min;
  if (L < 1e-12 || positions.length === 0) return;
  const other1 = (a + 1) % 3; const other2 = (a + 2) % 3;

  if (type === 'bend') {
    applyBend(g, a, min, L, amount, dir);
    recompute(g);
    return;
  }

  for (let i = 0; i + 2 < positions.length; i += 3) {
    const pa = positions[i + a]!;
    const t = clamp01((pa - min) / L);
    if (type === 'taper') {
      const f = 1 - amount * t;
      positions[i + other1] = positions[i + other1]! * f;
      positions[i + other2] = positions[i + other2]! * f;
    } else { // twist
      const ang = (amount * Math.PI / 180) * t;
      const c = Math.cos(ang); const s = Math.sin(ang);
      const u = positions[i + other1]!; const v = positions[i + other2]!;
      positions[i + other1] = u * c - v * s;
      positions[i + other2] = u * s + v * c;
    }
  }
  recompute(g);
}

function applyBend(g: THREE.BufferGeometry, a: number, min: number, L: number, amount: number, dir?: DeformAxis): void {
  const theta = amount * Math.PI / 180;
  if (Math.abs(theta) < 1e-6) return;
  const positions = posArray(g);
  const R = L / theta;
  // choose perpendicular bend direction
  let d: number; // axis index for perpendicular direction
  if (dir !== undefined) {
    const di = axisIndex(dir);
    if (di === a) throw new DslError(`bend 'dir' must be perpendicular to axis`, 0, 1, 'semantic');
    d = di;
  } else {
    // documented defaults: axis:x->+Y(1), axis:y->+X(0), axis:z->+X(0)
    d = a === 1 ? 0 : a === 0 ? 1 : 0;
  }
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const s = positions[i + a]! - min;
    const p = positions[i + d]!;
    const t = clamp01(s / L);
    const alpha = t * theta;
    const sin = Math.sin(alpha); const cos = Math.cos(alpha);
    // circular arc in plane (a, d), pivot at (min, d=0)
    const aNew = min + (R - p) * sin;
    const dNew = R - (R - p) * cos;
    positions[i + a] = aNew;
    positions[i + d] = dNew;
  }
}

function axisIndex(axis: DeformAxis): number { return axis === 'x' ? 0 : axis === 'y' ? 1 : 2; }

// ---------------- mirror ----------------

/** Clone geometry reflected across `axisIdx`, winding flipped, normals recomputed. */
export function mirrorGeometry(g: THREE.BufferGeometry, axisIdx: number): THREE.BufferGeometry {
  const out = g.clone();
  const pos = out.getAttribute('position') as THREE.BufferAttribute;
  const arr = pos.array as Float32Array;
  for (let i = 0; i < pos.count; i++) {
    if (axisIdx === 0) arr[i * 3] = -arr[i * 3]!;
    else if (axisIdx === 1) arr[i * 3 + 1] = -arr[i * 3 + 1]!;
    else arr[i * 3 + 2] = -arr[i * 3 + 2]!;
  }
  // flip winding
  const idx = out.getIndex();
  if (idx) {
    const a = idx.array;
    for (let i = 0; i + 2 < idx.count; i += 3) { const t = a[i + 1]!; a[i + 1] = a[i + 2]!; a[i + 2] = t; }
    idx.needsUpdate = true;
  } else {
    // non-indexed: reverse vertex order within each triangle + swap attributes
    reverseNonIndexedTriangles(out);
  }
  recompute(out);
  return out;
}

function reverseNonIndexedTriangles(g: THREE.BufferGeometry): void {
  const names = Object.keys(g.attributes);
  for (const name of names) {
    const attr = g.getAttribute(name) as THREE.BufferAttribute;
    const size = attr.itemSize;
    const copy = (attr.array as Float32Array).slice();
    const n = attr.count;
    for (let t = 0; t + 2 < n; t += 3) {
      // swap vertex 1 and 2 in triangle
      for (let c = 0; c < size; c++) {
        (attr.array as Float32Array)[(t + 1) * size + c] = copy[(t + 2) * size + c]!;
        (attr.array as Float32Array)[(t + 2) * size + c] = copy[(t + 1) * size + c]!;
      }
    }
    attr.needsUpdate = true;
  }
}

// ---------------- noise (B3D v4: extracted to ./noise.ts; re-exported for backward compat) ----------------

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
function smoothstep(t: number): number { return t * t * (3 - 2 * t); }

import { hash3, valueNoise3 } from './noise';
export { hash3, valueNoise3 };
// re-export noise for tests
export { valueNoise3 as noise3 };
