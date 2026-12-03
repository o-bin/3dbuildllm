import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import {
  manifoldReport, meshConnectedComponents, meshSelfIntersections, meshWorldTriangles, type WorldTri,
} from '../src/geometry/meshQuery';

const N = '\n';
const ID = new THREE.Matrix4();

function meshNode(g: THREE.BufferGeometry, name?: string): SceneNode {
  return { kind: 'mesh', geometry: g, matrix: ID.clone(), material: { color: '#fff', roughness: 1, metalness: 0, opacity: 1, emissive: '#000', emissiveIntensity: 0 }, anchors: new Map(), anchorOrient: new Map(), ...(name ? { name } : {}) };
}
function allPass(src: string): boolean { const r = interpret(src); return r.contracts.length > 0 && r.contracts.every((c) => c.passed); }

// ---------------- meshConnectedComponents ----------------

describe('v5.6e meshConnectedComponents', () => {
  it('single sphere -> 1 component', () => {
    const comps = meshConnectedComponents(meshNode(new THREE.SphereGeometry(1, 16, 12)), ID);
    expect(comps.length).toBe(1);
    expect(comps[0]!.triCount).toBeGreaterThan(0);
    expect(Number.isFinite(comps[0]!.center.x)).toBe(true);
  });
  it('two disjoint islands in one mesh -> 2 components with centroids + triCounts', () => {
    const a = new THREE.BoxGeometry(1, 1, 1); const b = new THREE.BoxGeometry(1, 1, 1);
    // merge into a single BufferGeometry, offset second island by +10
    const merged = new THREE.BufferGeometry();
    const pa = (a.getAttribute('position').array as Float32Array); const pb = (b.getAttribute('position').array as Float32Array).slice();
    for (let i = 0; i < pb.length; i += 3) pb[i] = pb[i]! + 10;
    const ia = Array.from(a.getIndex()!.array as ArrayLike<number>); const ib = Array.from(b.getIndex()!.array as ArrayLike<number>);
    const pos = [...Array.from(pa), ...Array.from(pb)]; const idx: number[] = [...ia]; const off = pa.length / 3; for (let i = 0; i < ib.length; i++) idx.push(ib[i]! + off);
    merged.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); merged.setIndex(idx);
    const comps = meshConnectedComponents(meshNode(merged), ID);
    expect(comps.length).toBe(2);
    const total = comps.reduce((s, c) => s + c.triCount, 0); expect(total).toBeGreaterThan(0);
    expect(comps.some((c) => c.center.x > 5)).toBe(true);
  });
});

// ---------------- verify_single_component ----------------

describe('v5.6e verify_single_component', () => {
  it('single watertight mesh passes; emits 0 triangles', () => {
    const r = interpret(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}verify_single_component b`);
    expect(r.contracts.length).toBe(1); expect(r.contracts[0]!.passed).toBe(true);
  });
  it('group of separate single-component meshes passes (per-leaf check)', () => {
    const src = `group g { box name:a${N} box name:b${N} at 3,0,0 }${N}verify_single_component g`;
    expect(allPass(src)).toBe(true);
  });
  it('a single MeshNode with a detached floating island FAILS with count + centroid + triCount', () => {
    // SDF union of two disjoint spheres -> one watertight MeshNode, 2 components
    const src = `create sdf name:isle resolution:24 smoothIters:0 { sd_sphere center:-1,0,0 radius:0.4 sd_sphere center:1,0,0 radius:0.4 }${N}verify_single_component isle`;
    const r = interpret(src);
    expect(r.contracts.length).toBe(1);
    expect(r.contracts[0]!.passed).toBe(false);
    expect(r.contracts[0]!.message).toMatch(/2 connected components/);
    expect(r.contracts[0]!.message).toMatch(/center=\(/);
    expect(r.contracts[0]!.message).toMatch(/triCount=/);
  });
  it('scene keyword checks every leaf', () => {
    const r = interpret(`box name:a${N}verify_single_component scene`);
    expect(r.contracts[0]!.passed).toBe(true);
  });
});

// ---------------- meshSelfIntersections ----------------

describe('v5.6e meshSelfIntersections', () => {
  it('two crossing triangles (no shared verts) -> count>0 + firstCenter', () => {
    const t1: WorldTri = { a: new THREE.Vector3(0, 0, 0), b: new THREE.Vector3(2, 0, 0), c: new THREE.Vector3(1, 2, 0) };
    const t2: WorldTri = { a: new THREE.Vector3(1, -1, 1), b: new THREE.Vector3(1, 3, 1), c: new THREE.Vector3(1, 0.5, -1) };
    const res = meshSelfIntersections([t1, t2]);
    expect(res.count).toBeGreaterThan(0);
    expect(res.firstCenter).toBeDefined();
    expect(Number.isFinite(res.firstCenter!.x)).toBe(true);
  });
  it('watertight sphere -> count=0', () => {
    const tris = meshWorldTriangles(meshNode(new THREE.SphereGeometry(1, 24, 16)), ID);
    expect(meshSelfIntersections(tris).count).toBe(0);
  });
  it('skips pairs sharing a quantized vertex + collapsed poles', () => {
    // collapsed pole triangle (2 distinct verts) + a normal triangle
    const pole: WorldTri = { a: new THREE.Vector3(0, 0, 0), b: new THREE.Vector3(0, 0, 0), c: new THREE.Vector3(1, 0, 0) };
    const t: WorldTri = { a: new THREE.Vector3(0, 0, 0), b: new THREE.Vector3(1, 0, 0), c: new THREE.Vector3(0, 1, 0) };
    expect(meshSelfIntersections([pole, t]).count).toBe(0);
  });
});

// ---------------- verify_no_self_intersect ----------------

describe('v5.6e verify_no_self_intersect', () => {
  it('watertight mesh passes', () => {
    expect(allPass(`box name:b${N}verify_no_self_intersect b`)).toBe(true);
  });
  it('sphere passes', () => {
    expect(allPass(`sphere name:s radius:1 widthSegments:24 heightSegments:16${N}verify_no_self_intersect s`)).toBe(true);
  });
});

// ---------------- ManifoldReport extension ----------------

describe('v5.6e ManifoldReport spatial defects', () => {
  it('ok mesh: no defectCenter / defectBBox; collapsed poles not defects', () => {
    const rep = manifoldReport(meshNode(new THREE.SphereGeometry(1, 24, 16)), ID);
    expect(rep.ok).toBe(true);
    expect(rep.defectCenter).toBeUndefined();
    expect(rep.defectBBox).toBeUndefined();
    expect(rep.componentCount).toBe(1);
    // collapsed pole triangles on sphere are not counted as degenerate/defects
    expect(rep.degenerateTris ?? 0).toBe(0);
    expect(rep.openEdges ?? 0).toBe(0);
    expect(rep.nonManifoldEdges ?? 0).toBe(0);
  });
  it('open mesh (plane): openEdges>0 + defectCenter/defectBBox world-space', () => {
    const rep = manifoldReport(meshNode(new THREE.PlaneGeometry(1, 1, 4, 4)), ID);
    expect(rep.ok).toBe(false);
    expect((rep.openEdges ?? 0)).toBeGreaterThan(0);
    expect(rep.defectCenter).toBeDefined();
    expect(rep.defectBBox).toBeDefined();
    expect(Number.isFinite(rep.defectCenter!.x)).toBe(true);
  });
  it('existing fields intact', () => {
    const rep = manifoldReport(meshNode(new THREE.BoxGeometry(1, 1, 1)), ID);
    expect(typeof rep.validTris).toBe('number'); expect(typeof rep.collapsedTris).toBe('number');
    expect(typeof rep.signedVolume).toBe('number'); expect(typeof rep.nonFinite).toBe('boolean');
    expect(Array.isArray(rep.issues)).toBe(true); expect(typeof rep.ok).toBe('boolean');
  });
});

// ---------------- verify_manifold spatial defect location ----------------

describe('v5.6e verify_manifold reports world-space defect location', () => {
  it('failed verify_manifold includes at (x,y,z)', () => {
    const r = interpret(`plane name:p${N}verify_manifold p`);
    expect(r.contracts[0]!.passed).toBe(false);
    expect(r.contracts[0]!.message).toMatch(/at \([^)]+\)/);
  });
  it('inspect surfaces defect + keeps FAILED format', () => {
    // covered by inspect; here assert message shape
    const r = interpret(`plane name:p${N}verify_manifold p`);
    expect(r.contracts[0]!.message).toMatch(/FAILED/);
  });
  it('keyword accepted + no error', () => {
    expect(() => interpretSource(`box name:b${N}verify_manifold b`)).not.toThrow();
  });
});
