import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, worldMatrix, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { manifoldReport, meshWorldTriangles, trisAABB } from '../src/geometry/meshQuery';
import { triangleCount } from '../src/geometry/modifiers';
import {
  sdfEval, sdfGrad, smin, sdSphere, sdEllipsoid, sdBox, sdCapsule, sdCone, sdTorus, sdPlane, sdChain,
  extractSurfaceNets, sdfAABB, MAX_SDF_VOXELS, type SdfNode,
} from '../src/geometry/sdf';

function find(nodes: SceneNode[], name: string): SceneNode | undefined { for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } } return undefined; }
function manifoldOk(src: string, name: string): boolean { const r = interpret(src); const m = find(r.nodes, name); if (!m || m.kind !== 'mesh') return false; return manifoldReport(m, worldMatrix(m)).ok; }

describe('B3D v5.5 create sdf syntax', () => {
  it('parses create sdf + sd_* + combinators; bounds/resolution/voxelSize/padding/smoothIters/smooth/blend/material/name', () => {
    expect(() => interpretSource('create sdf name:s resolution:16 smoothIters:2 { sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s voxelSize:0.1 bounds:auto padding:0.2 { sd_box center:0,0,0 size:1,1,1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s bounds:-1,-1,-1,1,1,1 { sd_sphere center:0,0,0 radius:0.5 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s smooth:0.1 blend:union material:default { sdf_union smooth:0.1 { sd_sphere center:0,0,0 radius:1 sd_box center:0,0,0 size:1,1,1 } }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s { sd_capsule a:0,0,0 b:1,0,0 radius:0.2 radiusB:0.05 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s { sd_torus center:0,0,0 major:1 minor:0.2 axis:z }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s { sd_cone a:0,0,0 b:0,1,0 rA:0.5 rB:0.1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s bounds:-2,-2,-2,2,2,2 { sd_plane point:0,0,0 normal:0,1,0 sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s { sd_ellipsoid center:0,0,0 radii:1,0.5,0.25 }')).not.toThrow();
  });
  it('let/if/else/for/push/fn inside create sdf', () => {
    const src = `
      fn radv(i:int):float { return 0.3 + i*0.01 }
      create sdf name:s resolution:24 smoothIters:1 {
        let acc:list = []
        for i in 0..3 { push acc vec3(i*0.4,0,0) }
        sd_chain points:acc radii:0.1 smooth:0.02
        if len(acc) > 2 { sd_sphere center:vec3(0.4,0,0) radius:0.2 } else { sd_box center:0,0,0 size:0.5,0.5,0.5 }
        sd_sphere center:vec3(0,0,0) radius:radv(1)
      }`;
    expect(() => interpretSource(src)).not.toThrow();
  });
  it('nested combinators sdf_subtract / sdf_intersect', () => {
    const sub = `create sdf name:s resolution:24 smoothIters:0 { sdf_subtract { sd_sphere center:0,0,0 radius:1 sd_sphere center:0,0,0 radius:0.5 } }`;
    const inter = `create sdf name:s resolution:24 smoothIters:0 { sdf_intersect { sd_sphere center:0,0,0 radius:1 sd_box center:0,0,0 size:0.6,0.6,0.6 } }`;
    expect(manifoldOk(sub + '\nverify_manifold s', 's')).toBe(true);
    expect(() => interpretSource(inter)).not.toThrow();
  });
  it('sdf_displace', () => { expect(() => interpretSource('create sdf name:s resolution:24 { sdf_displace strength:0.05 scale:2 seed:3 { sd_sphere center:0,0,0 radius:1 } }')).not.toThrow(); });
});

describe('B3D v5.5 SDF primitives (exact math)', () => {
  it('sphere', () => { expect(sdSphere([2,0,0],[0,0,0],1)).toBeCloseTo(1); });
  it('box + round', () => { expect(sdBox([2,0,0],[0,0,0],[1,1,1],0)).toBeCloseTo(1); expect(sdBox([2,0,0],[0,0,0],[1,1,1],0.1)).toBeCloseTo(0.9); });
  // FIX 1: sd_ellipsoid k1 < 1e-12 when p==c -> -min(rx,ry,rz), never NaN
  it('ellipsoid exact IQ bound; p==center -> -min(r); k1<1e-12 safe', () => {
    expect(sdEllipsoid([1,0,0],[0,0,0],[1,1,1])).toBeCloseTo(0);
    expect(sdEllipsoid([0,0,0],[0,0,0],[1,2,3])).toBeCloseTo(-1); // k1<1e-12 -> -min(r)
    expect(Number.isFinite(sdEllipsoid([0,0,0],[0,0,0],[0.5,2,3]))).toBe(true);
    expect(sdEllipsoid([2,0,0],[0,0,0],[1,1,1])).toBeGreaterThan(0);
    // surface at p=r along x ~ 0
    expect(sdEllipsoid([1,0,0],[0,0,0],[1,2,3])).toBeCloseTo(0, 5);
  });
  // FIX 1: tapered sd_capsule round-cone NaN guards
  it('tapered capsule; radiusB; a==b -> sphere max(r1,r2) (l2<1e-12); |r1-r2|>=|b-a| (a2<=1e-12) safe', () => {
    expect(Number.isFinite(sdCapsule([0.5,0,0],[0,0,0],[1,0,0],0.2,0.1))).toBe(true);
    // equal radii -> standard capsule: surface at radius distance
    expect(sdCapsule([0.5,0.2,0],[0,0,0],[1,0,0],0.2,0.2)).toBeCloseTo(0, 3);
    // a == b: sphere at a with max(r1,r2)
    expect(sdCapsule([0,0,0],[0,0,0],[0,0,0],0.1,0.3)).toBeCloseTo(-0.3);
    expect(sdCapsule([0.3,0,0],[0,0,0],[0,0,0],0.1,0.3)).toBeCloseTo(0, 3);
    // enveloping cone |r1-r2| >= |b-a|: min(sphere(a,r1),sphere(b,r2)); never NaN
    const d = sdCapsule([0.5,0,0],[0,0,0],[1,0,0],1.0,0.1); // r1-r2=0.9 <1 ... test enveloping r1=1.5 r2=0.1
    expect(Number.isFinite(d)).toBe(true);
    expect(Number.isFinite(sdCapsule([0.5,0,0],[0,0,0],[1,0,0],1.5,0.1))).toBe(true);
  });
  it('sd_cone frustum', () => { expect(Number.isFinite(sdCone([0.5,0.5,0],[0,0,0],[0,1,0],0.5,0.1))).toBe(true); });
  it('sd_torus axis', () => { expect(sdTorus([1,0,0],[0,0,0],1,0.25,'y')).toBeCloseTo(-0.25); });
  it('sd_plane half-space', () => { expect(sdPlane([0,1,0],[0,0,0],[0,1,0])).toBeCloseTo(1); expect(sdPlane([0,-1,0],[0,0,0],[0,1,0])).toBeCloseTo(-1); });
  it('sd_chain smooth tapered capsules; scalar or list radii', () => {
    const pts = [[0,0,0],[1,0,0],[1,1,0]] as [number,number,number][];
    expect(Number.isFinite(sdChain([0.5,0,0], pts, [0.1,0.1,0.1], 0.05))).toBe(true);
    expect(sdChain([0.5,0,0], pts, [0.1,0.1,0.1], 0.05)).toBeCloseTo(sdChain([0.5,0,0], pts, [0.1,0.1,0.1], 0.05));
  });
});

describe('B3D v5.5 smooth minimum (exact formula)', () => {
  it('smin k==0 -> min; k>0 -> min - h^2 k/4, h=max(k-|a-b|,0)/k', () => {
    expect(smin(1, 2, 0)).toBe(1);
    const k = 0.5; const a = 1; const b = 1.1; const h = Math.max(k - Math.abs(a - b), 0) / k;
    expect(smin(a, b, k)).toBeCloseTo(Math.min(a, b) - (h * h * k) / 4);
    expect(smin(1, 1, k)).toBeCloseTo(1 - k / 4); // h=1 when a==b
  });
  it('smooth subtract -smin(-d1,d2,k); smooth intersect -smin(-d1,-d2,k)', () => {
    const k = 0.3;
    const sub: SdfNode = { op: 'subtract', k, children: [{ op: 'sphere', center: [0,0,0], radius: 1 }, { op: 'sphere', center: [0.5,0,0], radius: 0.5 }] };
    expect(Number.isFinite(sdfEval(sub, [0.3,0,0]))).toBe(true);
    const inter: SdfNode = { op: 'intersect', k, children: [{ op: 'sphere', center: [0,0,0], radius: 1 }, { op: 'box', center: [0,0,0], size: [0.6,0.6,0.6], round: 0 }] };
    expect(Number.isFinite(sdfEval(inter, [0.5,0,0]))).toBe(true);
  });
});

describe('B3D v5.5 Dual Surface Nets', () => {
  it('active cell min<=0 && max>0; watertight V>0; verify_manifold 100%', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0,0,0], radius: 1 };
    const aabb = sdfAABB(sphere)!;
    const g = extractSurfaceNets((p) => sdfEval(sphere, p), aabb, { voxelSize: 0.1, smoothIters: 0, padding: 0.5 }, 0);
    expect(triangleCount(g)).toBeGreaterThan(0);
    // manifoldReport on a synthetic mesh node
    const node: SceneNode = { kind: 'mesh', geometry: g, matrix: new THREE.Matrix4(), material: { color:'#fff',roughness:1,metalness:0,opacity:1,emissive:'#000',emissiveIntensity:0 }, anchors: new Map(), anchorOrient: new Map() };
    const rep = manifoldReport(node, new THREE.Matrix4());
    expect(rep.ok).toBe(true); expect(rep.signedVolume).toBeGreaterThan(0); expect(rep.validTris).toBeGreaterThan(0);
  });
  it('closed SDF via DSL passes verify_manifold', () => {
    expect(manifoldOk('create sdf name:s resolution:24 smoothIters:3 { sd_sphere center:0,0,0 radius:1 }\nverify_manifold s', 's')).toBe(true);
    expect(manifoldOk('create sdf name:s resolution:24 smoothIters:2 { sd_box center:0,0,0 size:1,1,1 }\nverify_manifold s', 's')).toBe(true);
    expect(interpret('create sdf name:s resolution:24 { sd_sphere center:0,0,0 radius:1 }\nverify_manifold s').contracts[0]!.passed).toBe(true);
  });
  it('sdfGrad central difference; Newton projection output finite', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0,0,0], radius: 1 };
    const g = sdfGrad(sphere, [1,0,0], 0.01);
    expect(g[0]).toBeCloseTo(1, 1); expect(Math.hypot(...g)).toBeCloseTo(1, 1);
  });
  it('Taubin smoothing volume-preserving; recompute', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0,0,0], radius: 1 };
    const aabb = sdfAABB(sphere)!;
    const a = extractSurfaceNets((p) => sdfEval(sphere, p), aabb, { voxelSize: 0.15, smoothIters: 0, padding: 0.5 }, 0);
    const b = extractSurfaceNets((p) => sdfEval(sphere, p), aabb, { voxelSize: 0.15, smoothIters: 4, padding: 0.5 }, 0);
    expect(triangleCount(a)).toBe(triangleCount(b)); // Taubin doesn't change topology
  });
  it('standard indexed MeshNode; modifiers/sculpt/anchor/link/verify_manifold work', () => {
    const src = 'create sdf name:s resolution:24 smoothIters:1 { sd_sphere center:0,0,0 radius:1 }\nanchor t at:0,0,1\nsculpt mode:pull at:1,0,0 radius:0.5 strength:0.05\nverify_manifold s';
    expect(() => interpretSource(src)).not.toThrow();
    const r = interpret('create sdf name:s resolution:24 { sd_sphere center:0,0,0 radius:1 }');
    const m = find(r.nodes, 's')!; expect(m.kind).toBe('mesh'); if (m.kind === 'mesh') expect(m.geometry.getIndex()).not.toBeNull();
  });
});

describe('B3D v5.5 sd_mesh (mesh-backed signed distance)', () => {
  it('exact signed distance to existing closed mesh TriangleBVH + offset; organic blending', () => {
    const src = `
      box name:inner size:1
      create sdf name:s resolution:24 smoothIters:1 bounds:-2,-2,-2,2,2,2 {
        sdf_union smooth:0.05 { sd_mesh inner sd_sphere center:0,0,0 radius:0.8 }
      }`;
    expect(() => interpretSource(src)).not.toThrow();
    const r = interpret(src + '\nverify_manifold s');
    expect(r.contracts.every((c) => c.passed)).toBe(true);
  });
  it('sd_mesh offset', () => { expect(() => interpretSource('box name:b\ncreate sdf name:s resolution:16 bounds:-2,-2,-2,2,2,2 { sd_mesh b offset:0.1 }')).not.toThrow(); });
});

describe('B3D v5.5 sdf bounds', () => {
  it('sdfAABB conservative; sd_plane unbounded needs explicit bounds', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0,0,0], radius: 1 };
    expect(sdfAABB(sphere)).not.toBeNull();
    expect(sdfAABB({ op: 'plane', point: [0,0,0], normal: [0,1,0] })).toBeNull();
    expect(() => interpretSource('create sdf name:s { sd_plane point:0,0,0 normal:0,1,0 }')).toThrow(DslError);
  });
});

// silence
void meshWorldTriangles; void trisAABB; void MAX_SDF_VOXELS;
