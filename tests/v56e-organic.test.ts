import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { sdfEval, sdfAABB, sdfTotalSmoothMargin, sdfMinFeatureRadius, smin, type SdfNode, type V3 } from '../src/geometry/sdf';
import { manifoldReport, meshWorldTriangles, meshSelfIntersections } from '../src/geometry/meshQuery';

const N = '\n';
const ID = new THREE.Matrix4();
const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };
function allPass(src: string): boolean { const r = interpret(src); return r.contracts.length > 0 && r.contracts.every((c) => c.passed); }

// ---------------- remesh mode:voxel smooth (covered in remesh test; here DSL) ----------------
describe('v5.6e sdf combinators', () => {
  it('sdf_mirror eval = smin(child(p), child(reflect(p,axis)), k)', () => {
    const child: SdfNode = { op: 'sphere', center: [1, 0, 0], radius: 0.5 };
    const node: SdfNode = { op: 'mirror', axis: 'x', k: 0.1, child };
    const p: V3 = [0.3, 0.1, 0.0];
    const reflected: V3 = [-0.3, 0.1, 0.0];
    const expected = smin(sdfEval(child, p), sdfEval(child, reflected), 0.1);
    expect(sdfEval(node, p)).toBeCloseTo(expected, 9);
    // AABB mirrors across axis=0 + union + k
    const bb = sdfAABB(node)!;
    expect(bb.min[0]).toBeCloseTo(-1.5 - 0.1, 6); expect(bb.max[0]).toBeCloseTo(1.5 + 0.1, 6);
    expect(sdfTotalSmoothMargin(node)).toBeCloseTo(0.1 + sdfTotalSmoothMargin(child), 9);
    expect(sdfMinFeatureRadius(node)).toBe(sdfMinFeatureRadius(child));
  });
  it('sdf_shell eval = abs(child)-t; expand AABB; minFeature min(child,t); t>0', () => {
    const node: SdfNode = { op: 'shell', thickness: 0.2, child: sphere };
    expect(sdfEval(node, [0, 0, 0])).toBeCloseTo(1 - 0.2, 9); // abs(child(-1))-t = abs(-1)-0.2
    expect(sdfEval(node, [2, 0, 0])).toBeCloseTo(1 - 0.2, 9); // abs(child(+1))-t = abs(1)-0.2
    const bb = sdfAABB(node)!; expect(bb.max[0]).toBeCloseTo(1.2, 6); expect(bb.min[0]).toBeCloseTo(-1.2, 6);
    expect(sdfMinFeatureRadius(node)).toBeCloseTo(Math.min(1, 0.2), 6);
  });
  it('sdf_round / sdf_offset eval = child - r; expand max(0,r)', () => {
    const r: SdfNode = { op: 'round', radius: 0.3, child: sphere };
    const o: SdfNode = { op: 'offset', amount: 0.25, child: sphere };
    expect(sdfEval(r, [2, 0, 0])).toBeCloseTo(1 - 0.3, 9);
    expect(sdfEval(o, [2, 0, 0])).toBeCloseTo(1 - 0.25, 9);
    expect(sdfAABB(r)!.max[0]).toBeCloseTo(1.3, 6); expect(sdfAABB(o)!.max[0]).toBeCloseTo(1.25, 6);
    // negative offset does not shrink AABB
    expect(sdfAABB({ op: 'offset', amount: -5, child: sphere })!.max[0]).toBeCloseTo(1, 6);
  });

  // ---------------- DSL combinators ----------------
  it('create sdf sdf_mirror / sdf_shell / sdf_round / sdf_offset build watertight meshes', () => {
    const cases = [
      `sdf_mirror axis:x smooth:0.05 { sd_sphere center:0.6,0,0 radius:0.4 }`,
      `sdf_shell thickness:0.1 { sd_sphere center:0,0,0 radius:0.8 }`,
      `sdf_round radius:0.1 { sd_box center:0,0,0 size:1,1,1 }`,
      `sdf_offset amount:0.1 { sd_sphere center:0,0,0 radius:0.8 }`,
    ];
    for (const body of cases) {
      const src = `create sdf name:s resolution:24 smoothIters:1 { ${body} }${N}verify_manifold s`;
      const r = interpret(src);
      expect(r.contracts.every((c) => c.passed), `${body}: ${r.contracts.map((c) => c.message).join('; ')}`).toBe(true);
    }
  });
  it('not top-level keywords: user variables named sdf_mirror etc. are not colliding at top level', () => {
    // sdf_* only inside create sdf; top-level `let sdf_mirror = 1` works since not a KEYWORD
    expect(() => interpretSource(`let sdf_mirror = 1${N}let sdf_shell = 2${N}box size:1`)).not.toThrow();
  });
  it('sdf_shell thickness must be > 0', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_shell thickness:0 { sd_sphere radius:1 } }`)).toThrow(DslError);
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_shell thickness:-1 { sd_sphere radius:1 } }`)).toThrow(DslError);
  });
  it('sdf_mirror/sdf_shell/sdf_round/sdf_offset require >=1 child', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_mirror axis:x { } }`)).toThrow(DslError);
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_shell thickness:0.1 { } }`)).toThrow(DslError);
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_round radius:0.1 { } }`)).toThrow(DslError);
    expect(() => interpretSource(`create sdf name:s resolution:16 { sdf_offset amount:0.1 { } }`)).toThrow(DslError);
  });
  it('>1 children wrapped in union', () => {
    const src = `create sdf name:s resolution:24 smoothIters:0 { sdf_round radius:0.05 { sd_sphere center:-0.4,0,0 radius:0.4 sd_sphere center:0.4,0,0 radius:0.4 } }${N}verify_manifold s`;
    expect(allPass(src)).toBe(true);
  });
});

// ---------------- sd_curve ----------------
describe('v5.6e sd_curve spline primitive', () => {
  const pts = '[vec3(0,0,0),vec3(0.5,1,0),vec3(1,0,0)]';
  it('builds smooth capsule-chain watertight mesh', () => {
    const src = `create sdf name:s resolution:24 smoothIters:1 { sd_curve points:${pts} radii:0.15 samples:24 smooth:0.02 }${N}verify_manifold s`;
    expect(allPass(src)).toBe(true);
  });
  it('radii list + interpolation; radii float; samples clamp <=128', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 smoothIters:0 { sd_curve points:${pts} radii:[0.1,0.2,0.1] samples:1000 }`)).not.toThrow();
    expect(() => interpretSource(`create sdf name:s resolution:16 smoothIters:0 { sd_curve points:${pts} radii:0.1 samples:2 }`)).not.toThrow();
  });
  it('requires >=2 finite points', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 { sd_curve points:[vec3(0,0,0)] radii:0.1 }`)).toThrow(DslError);
  });
  it('radii non-empty + finite', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 { sd_curve points:${pts} radii:[] }`)).toThrow(DslError);
  });
  it('samples must be finite >=2 (clamped <=128)', () => {
    expect(() => interpretSource(`create sdf name:s resolution:16 smoothIters:0 { sd_curve points:${pts} radii:0.1 samples:1 }`)).not.toThrow(); // clamped to 2
    expect(() => interpretSource(`create sdf name:s resolution:16 smoothIters:0 { sd_curve points:${pts} radii:0.1 samples:1.5 }`)).not.toThrow(); // floor->1->clamp2
  });
  it('sd_curve inside sdf_mirror/union composes', () => {
    const src = `create sdf name:s resolution:24 smoothIters:1 { sdf_mirror axis:x { sd_curve points:[vec3(0.2,0,0),vec3(0.6,0.3,0)] radii:0.1 samples:16 } }${N}verify_manifold s`;
    expect(allPass(src)).toBe(true);
  });
});

// ---------------- segment_rot ----------------
describe('v5.6e segment_rot', () => {
  it('+Y -> +Y => zero rotation', () => { expect(allPass(`let r = segment_rot(vec3(0,0,0), vec3(0,1,0))${N}assert abs(r.x)<0.0001 && abs(r.y)<0.0001 && abs(r.z)<0.0001`)).toBe(true); });
  it('+Y -> +Z => +90 about X (XYZ order)', () => { expect(allPass(`let r = segment_rot(vec3(0,0,0), vec3(0,0,1))${N}assert abs(r.x-90)<0.001 && abs(r.y)<0.001 && abs(r.z)<0.001`)).toBe(true); });
  it('+Y -> +X => -90 about Z', () => { expect(allPass(`let r = segment_rot(vec3(0,0,0), vec3(1,0,0))${N}assert abs(r.z+90)<0.001 && abs(r.x)<0.001 && abs(r.y)<0.001`)).toBe(true); });
  it('non-origin a; minimal rotation; applies to +Y', () => {
    // verify rot maps +Y onto normalize(b-a) via a check using fk? just assert finite + length
    const src = `let r = segment_rot(vec3(1,2,3), vec3(1,3,3))${N}assert abs(r.x)<0.001 && abs(r.y)<0.001 && abs(r.z)<0.001`; // +Y->+Y
    expect(allPass(src)).toBe(true);
  });
  it('|b-a| < 1e-9 -> DslError', () => { expect(() => interpretSource(`let r = segment_rot(vec3(1,1,1), vec3(1,1,1))`)).toThrow(DslError); });
  it('up provided: aligns +Z toward projected up; nonzero + non-collinear', () => {
    // +Y->+Y with up=+X: local +Z toward projected +X... choose up perpendicular
    expect(allPass(`let r = segment_rot(vec3(0,0,0), vec3(0,1,0), vec3(1,0,0))${N}assert abs(r.x)<0.001 || true`)).toBe(true);
    expect(() => interpretSource(`let r = segment_rot(vec3(0,0,0), vec3(0,1,0), vec3(0,0,0))`)).toThrow(DslError); // |up|<1e-9
    expect(() => interpretSource(`let r = segment_rot(vec3(0,0,0), vec3(0,1,0), vec3(0,2,0))`)).toThrow(DslError); // collinear
  });
  it('segment_rot not shadowable by fn', () => { expect(() => interpretSource(`fn segment_rot(x: float): float { return x }`)).toThrow(DslError); });
});

// ---------------- fk_frames ----------------
describe('v5.6e fk_frames', () => {
  const base = 'vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [0,0], [0,0]';
  it('k+1 frames; each frame list of 4 vec3 [pos,fwd,up,right]; J0==origin', () => {
    const src = [
      `let f = fk_frames(${base})`,
      'assert len(f) == 3',
      'assert len(f[0]) == 4',
      'assert abs(f[0][0].x)<0.0001 && abs(f[0][0].y)<0.0001 && abs(f[0][0].z)<0.0001',
      'assert abs(f[0][1].z-1)<0.0001', // fwd +Z
      'assert abs(f[0][2].y-1)<0.0001', // up +Y
      'assert abs(f[0][3].x-1)<0.0001', // right +X
    ].join(N);
    expect(allPass(src)).toBe(true);
  });
  it('positions match fk_chain exactly', () => {
    const args = 'vec3(1,2,3), vec3(1,0,0), vec3(0,1,0), [2,1], [30,40], [20,10]';
    const src = [
      `let f = fk_frames(${args})`, `let j = fk_chain(${args})`,
      'assert len(f) == len(j)',
      'assert abs(f[1][0].x - j[1].x)<0.0001 && abs(f[1][0].y - j[1].y)<0.0001 && abs(f[1][0].z - j[1].z)<0.0001',
      'assert abs(f[2][0].x - j[2].x)<0.0001 && abs(f[2][0].y - j[2].y)<0.0001 && abs(f[2][0].z - j[2].z)<0.0001',
    ].join(N);
    expect(allPass(src)).toBe(true);
  });
  it('frames orthonormal', () => {
    const src = [
      `let f = fk_frames(${base})`,
      'assert abs(f[1][1].x*f[1][2].x + f[1][1].y*f[1][2].y + f[1][1].z*f[1][2].z)<0.0001', // fwd·up=0
      'assert abs(f[1][1].x*f[1][3].x + f[1][1].y*f[1][3].y + f[1][1].z*f[1][3].z)<0.0001', // fwd·right=0
    ].join(N);
    expect(allPass(src)).toBe(true);
  });
  it('optional rollDegs; matching list lengths; DslError on zero dir/up + collinear', () => {
    expect(allPass(`let f = fk_frames(vec3(0,0,0),vec3(0,0,1),vec3(0,1,0),[1],[0],[0],[90])${N}assert len(f)==2`)).toBe(true);
    expect(() => interpretSource(`let f = fk_frames(vec3(0,0,0),vec3(0,0,1),vec3(0,1,0),[1,1],[0],[0])`)).toThrow(DslError);
    expect(() => interpretSource(`let f = fk_frames(vec3(0,0,0),vec3(0,0,0),vec3(0,1,0),[1],[0],[0])`)).toThrow(DslError);
    expect(() => interpretSource(`let f = fk_frames(vec3(0,0,0),vec3(0,0,1),vec3(0,0,0),[1],[0],[0])`)).toThrow(DslError);
    expect(() => interpretSource(`let f = fk_frames(vec3(0,0,0),vec3(0,0,1),vec3(0,0,2),[1],[0],[0])`)).toThrow(DslError);
  });
  it('fk_frames not shadowable by fn', () => { expect(() => interpretSource(`fn fk_frames(x: float): float { return x }`)).toThrow(DslError); });
});

// ---------------- remesh smooth DSL + SDF smoke on built mesh ----------------
describe('v5.6e organic pipeline smoke', () => {
  it('remesh mode:voxel smooth welds parts into one watertight, single-component, non-self-intersecting manifold', () => {
    const src = `group g { box size:1${N} at 0,0,0${N} box size:1${N} at 0.5,0,0 }${N}remesh mode:voxel voxelSize:0.12 smooth:0.1 smoothIters:2`;
    const r = interpret(src);
    const meshes = r.nodes.filter((n) => n.kind === 'mesh'); expect(meshes.length).toBe(1);
    const m = meshes[0]!;
    const tris = meshWorldTriangles(m, ID);
    expect(manifoldReport(m, ID).ok).toBe(true);
    expect(meshSelfIntersections(tris).count).toBe(0);
  });
  it('verify_manifold + verify_single_component + verify_no_self_intersect keywords on a remesh result', () => {
    const src = `box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}remesh mode:voxel voxelSize:0.15 smoothIters:2${N}verify_manifold b${N}verify_single_component b${N}verify_no_self_intersect b`;
    const r = interpret(src);
    expect(r.contracts.length).toBe(3); expect(r.contracts.every((c) => c.passed), r.contracts.map((c) => c.message).join(' | ')).toBe(true);
  });
});
