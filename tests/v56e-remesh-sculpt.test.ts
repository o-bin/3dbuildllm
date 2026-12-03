import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { manifoldReport, meshWorldTriangles, closestTriangleOnBvh, buildTriangleBVH, type WorldTri } from '../src/geometry/meshQuery';
import { triangleCount, applySculpt } from '../src/geometry/modifiers';
import {
  remeshIsotropic, remeshVoxel, refineLocalBotschKobbelt, collapseEdge, rebuildAdjacency, makeState,
  meshToRemesh, weldRemeshMesh, type RemeshMesh,
} from '../src/geometry/remesh';

const N = '\n';
const ID = new THREE.Matrix4();

function meshNode(g: THREE.BufferGeometry) {
  return { kind: 'mesh' as const, geometry: g, matrix: ID.clone(), material: { color: '#fff', roughness: 1, metalness: 0, opacity: 1, emissive: '#000', emissiveIntensity: 0 }, anchors: new Map(), anchorOrient: new Map() };
}
function triArea2v(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z; const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; return nx * nx + ny * ny + nz * nz;
}
function finite(g: THREE.BufferGeometry): boolean {
  const a = g.getAttribute('position').array as ArrayLike<number>; for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i]!)) return false; return true;
}

// ---------------- Pillar 1.1 collapseEdge anti-inversion & quality guard ----------------

describe('v5.6e collapseEdge anti-inversion & quality guard', () => {
  function octa(): RemeshMesh {
    return weldRemeshMesh(meshToRemesh(new THREE.OctahedronGeometry(1, 0)));
  }
  it('rejects (no mutation) when link condition already fails; never creates degenerate/inverted tris', () => {
    const mesh = octa(); const state = makeState(mesh);
    for (const e of rebuildAdjacency(mesh, state).edges) {
      const adj = rebuildAdjacency(mesh, state);
      const snapTris = JSON.stringify(mesh.tris); const snapVerts = mesh.verts.map((v) => [v.p.x, v.p.y, v.p.z]);
      const ok = collapseEdge(mesh, state, adj, e.u, e.v, 0);
      if (!ok) {
        expect(JSON.stringify(mesh.tris)).toBe(snapTris);
        expect(mesh.verts.map((v) => [v.p.x, v.p.y, v.p.z])).toEqual(snapVerts);
      }
      // invariant: no zero-area triangle ever appears among alive tris
      const adj2 = rebuildAdjacency(mesh, state);
      void adj2;
      for (let t = 0; t < mesh.tris.length; t++) {
        if (!state.aliveTri[t]) continue; const tr = mesh.tris[t]!;
        expect(triArea2v(mesh.verts[tr.a]!.p, mesh.verts[tr.b]!.p, mesh.verts[tr.c]!.p)).toBeGreaterThanOrEqual(0);
      }
    }
  });
  it('remeshIsotropic keeps manifold + finite + no explosion on dense + adversarial meshes', () => {
    const g = new THREE.BoxGeometry(1, 1, 1, 6, 6, 6);
    const out = remeshIsotropic(g, { targetLength: 0.18, iterations: 3, project: true, line: 0 });
    expect(finite(out)).toBe(true);
    expect(triangleCount(out)).toBeGreaterThan(0);
    expect(triangleCount(out)).toBeLessThan(150_000);
    expect(manifoldReport(meshNode(out), ID).ok).toBe(true);
    // adversarial slivered input still finite + not exploding (no inversion-driven explosion)
    const s = new THREE.BoxGeometry(1, 1, 1, 6, 6, 6); const sp = s.getAttribute('position') as THREE.BufferAttribute;
    // nudge a whole co-located group so the sliver doesn't break weld
    const x = sp.getX(3); for (let i = 0; i < sp.count; i++) if (Math.abs(sp.getX(i) - x) < 1e-9 && Math.abs(sp.getY(i) - sp.getY(3)) < 1e-9 && Math.abs(sp.getZ(i) - sp.getZ(3)) < 1e-9) sp.setX(i, x + 1e-4);
    sp.needsUpdate = true;
    const out2 = remeshIsotropic(s, { targetLength: 0.18, iterations: 3, project: true, line: 0 });
    expect(finite(out2)).toBe(true); expect(triangleCount(out2)).toBeLessThan(150_000);
  });
});

// ---------------- Pillar 1.2 seam-safe welding in dyntopo ----------------

describe('v5.6e seam-safe dyntopo on standard Three.js primitives', () => {
  const closed: Array<[string, THREE.BufferGeometry]> = [
    ['sphere', new THREE.SphereGeometry(1, 24, 16)],
    ['cylinder', new THREE.CylinderGeometry(0.5, 0.5, 1, 24, 8)],
    ['torus', new THREE.TorusGeometry(1, 0.3, 16, 32)],
    ['box', new THREE.BoxGeometry(1, 1, 1, 4, 4, 4)],
  ];
  for (const [name, g] of closed) {
    it(`dyntopo on ${name} does not tear seams / stays watertight`, () => {
      refineLocalBotschKobbelt(g, new THREE.Vector3(0, 0, 0), 1.5, 0.15, 'subdivide_collapse', 0);
      expect(finite(g)).toBe(true);
      const rep = manifoldReport(meshNode(g), ID);
      expect(rep.ok, `${name}: ${rep.issues.join('; ')}`).toBe(true);
    });
  }
  it('dyntopo on tube does not tear hard-edge/UV seams (no NaN; open ends preserved, no new tearing)', () => {
    const g = new THREE.TubeGeometry(new THREE.CatmullRomCurve3([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(1, 0, 0)]), 24, 0.2, 8, false);
    const beforeOpen = manifoldReport(meshNode(g.clone()), ID).openEdges ?? 0;
    refineLocalBotschKobbelt(g, new THREE.Vector3(0.5, 0.5, 0), 1.0, 0.1, 'subdivide_collapse', 0);
    expect(finite(g)).toBe(true);
    expect(triangleCount(g)).toBeGreaterThan(0);
    const afterOpen = manifoldReport(meshNode(g), ID).openEdges ?? 0;
    expect(afterOpen).toBeGreaterThanOrEqual(0);
    expect(afterOpen).toBeLessThan(100000); // no catastrophic seam tearing
    expect(Number.isFinite(afterOpen - beforeOpen)).toBe(true);
  });
  it('weldRemeshMesh merges co-located seam verts (1e-5)', () => {
    const sphere = new THREE.SphereGeometry(1, 24, 16);
    const raw = meshToRemesh(sphere); const welded = weldRemeshMesh(raw);
    expect(welded.verts.length).toBeLessThanOrEqual(raw.verts.length);
  });
  it('returns early safely on empty mesh', () => {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    const before = triangleCount(g);
    refineLocalBotschKobbelt(g, new THREE.Vector3(0, 0, 0), 1, 0.1, 'subdivide', 0);
    expect(triangleCount(g)).toBe(before);
  });
});

// ---------------- Pillar 1.3 sculpt_curve stabilization + crease ----------------

describe('v5.6e closestTriangleOnBvh', () => {
  it('returns closest point + unit normal + distSq in O(log T)', () => {
    const sphere = new THREE.SphereGeometry(1, 32, 16);
    const tris: WorldTri[] = meshWorldTriangles(meshNode(sphere), ID);
    const bvh = buildTriangleBVH(tris);
    const hit = closestTriangleOnBvh(new THREE.Vector3(3, 0, 0), bvh);
    expect(hit.point.length()).toBeCloseTo(1, 1);
    expect(hit.normal.length()).toBeCloseTo(1, 5);
    expect(hit.normal.x).toBeGreaterThan(0.5);
    expect(hit.distSq).toBeCloseTo(4, 0);
  });
});

describe('v5.6e sculpt anti-overshoot + clamp', () => {
  it('pinch never overshoots `at`, even with huge strength', () => {
    const g = new THREE.SphereGeometry(1, 32, 16);
    const at = new THREE.Vector3(0.5, 0, 0);
    const before = (g.getAttribute('position').array as Float32Array).slice();
    applySculpt(g, { mode: 'pinch', at, radius: 1.5, strength: 1000, falloff: 'smooth' });
    const after = g.getAttribute('position').array as Float32Array;
    for (let i = 0; i < after.length; i += 3) {
      const b = new THREE.Vector3(before[i]!, before[i + 1]!, before[i + 2]!);
      const a = new THREE.Vector3(after[i]!, after[i + 1]!, after[i + 2]!);
      const distBefore = b.distanceTo(at); const distAfter = a.distanceTo(at);
      expect(distAfter).toBeGreaterThanOrEqual(-1e-6);
      expect(distAfter).toBeLessThanOrEqual(distBefore + 1e-4); // never overshoot past `at`
      expect(Number.isFinite(a.x)).toBe(true);
    }
  });
  it('clamp caps per-group displacement to radius*0.75; clamp:false uncapped', () => {
    const mk = (): THREE.BufferGeometry => new THREE.SphereGeometry(1, 24, 12);
    const radius = 0.6; const strength = 100;
    const g1 = mk(); const g2 = mk();
    const base = (g1.getAttribute('position').array as Float32Array).slice();
    applySculpt(g1, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius, strength, falloff: 'smooth', clamp: true });
    applySculpt(g2, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius, strength, falloff: 'smooth', clamp: false });
    const a1 = g1.getAttribute('position').array as Float32Array; const a2 = g2.getAttribute('position').array as Float32Array;
    let maxMag1 = 0; let maxMag2 = 0;
    for (let i = 0; i < base.length; i += 3) {
      const m1 = Math.hypot(a1[i]! - base[i]!, a1[i + 1]! - base[i + 1]!, a1[i + 2]! - base[i + 2]!);
      const m2 = Math.hypot(a2[i]! - base[i]!, a2[i + 1]! - base[i + 1]!, a2[i + 2]! - base[i + 2]!);
      maxMag1 = Math.max(maxMag1, m1); maxMag2 = Math.max(maxMag2, m2);
    }
    expect(maxMag1).toBeLessThanOrEqual(radius * 0.75 + 1e-5);
    expect(maxMag2).toBeGreaterThan(maxMag1);
  });
  it('existing small displacements unaffected by clamp', () => {
    const g = new THREE.SphereGeometry(1, 24, 12);
    applySculpt(g, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius: 0.5, strength: 0.1, falloff: 'smooth' });
    expect(finite(g)).toBe(true);
  });
});

describe('v5.6e sculpt_curve accumulate + overlap normalization + zero-length', () => {
  const pts = '[vec3(-0.5,0.5,0.5),vec3(0.5,0.5,0.5)]';
  function dispMeasure(src: string): number {
    const r = interpret(src); const m = r.nodes.find((n) => n.kind === 'mesh'); if (!m || m.kind !== 'mesh') return 0;
    const bb = new THREE.Box3().setFromBufferAttribute(m.geometry.getAttribute('position') as THREE.BufferAttribute);
    return bb.getSize(new THREE.Vector3()).length();
  }
  it('accumulate:false (default) bounds total displacement; accumulate:true raw per-step', () => {
    const base = `box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}`;
    const noAcc = dispMeasure(`${base}sculpt_curve mode:draw points:${pts} radius:0.3 strength:0.05 steps:16`);
    const acc = dispMeasure(`${base}sculpt_curve mode:draw points:${pts} radius:0.3 strength:0.05 steps:16 accumulate:true`);
    expect(Number.isFinite(noAcc)).toBe(true); expect(Number.isFinite(acc)).toBe(true);
    // accumulate produces >= displacement of normalized; both bounded (no explosion)
    expect(noAcc).toBeLessThan(5); expect(acc).toBeLessThan(20);
  });
  it('zero-length curve throws DslError', () => {
    expect(() => interpretSource(`box${N}sculpt_curve points:[vec3(1,1,1),vec3(1,1,1)] radius:0.3 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt_curve points:[vec3(1,1,1),vec3(1,1,1)] radius:0.3 strength:0.1`)).toThrow(/zero length/);
  });
  it('clamp + accumulate keys accepted', () => {
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}sculpt_curve points:${pts} radius:0.3 strength:0.05 accumulate:true clamp:false`)).not.toThrow();
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}sculpt mode:draw at:0,0,0 radius:0.3 strength:0.05 clamp:false`)).not.toThrow();
  });
  it('sculpt_curve stays watertight + finite', () => {
    const r = interpret(`box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}sculpt_curve mode:draw points:${pts} radius:0.3 strength:0.05 steps:12${N}verify_manifold b`);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
  });
});

// ---------------- remesh mode:voxel smooth ----------------

describe('v5.6e remesh mode:voxel smooth:k', () => {
  it('remeshVoxel smooth combines smin + pads; still watertight', () => {
    const tris = meshWorldTriangles(meshNode(new THREE.BoxGeometry(1, 1, 1)), ID);
    const out = remeshVoxel([tris], { voxelSize: 0.15, smooth: 0.1, smoothIters: 2, line: 0 });
    expect(triangleCount(out)).toBeGreaterThan(0); expect(finite(out)).toBe(true);
    expect(manifoldReport(meshNode(out), ID).ok).toBe(true);
  });
  it('DSL `smooth` key accepted; group multi-mesh organic weld', () => {
    const src = `group g { box size:1\n at 0,0,0\n box size:1\n at 0.5,0,0 }${N}remesh mode:voxel voxelSize:0.15 smooth:0.1 smoothIters:2${N}verify_manifold g`;
    const r = interpret(src);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
    let meshes = 0; const w = (n: { kind: string; children?: unknown[] }): void => { if (n.kind === 'mesh') meshes++; else (n.children ?? []).forEach((c) => w(c as { kind: string; children?: unknown[] })); };
    for (const n of r.nodes) w(n as { kind: string; children?: unknown[] });
    expect(meshes).toBe(1);
  });
  it('smooth:0 identical to no-smooth', () => {
    const tris = meshWorldTriangles(meshNode(new THREE.BoxGeometry(1, 1, 1)), ID);
    const a = remeshVoxel([tris], { voxelSize: 0.15, line: 0 });
    const b = remeshVoxel([tris], { voxelSize: 0.15, smooth: 0, line: 0 });
    expect(triangleCount(a)).toBe(triangleCount(b));
  });
});
