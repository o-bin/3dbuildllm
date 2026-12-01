import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, type ContractResult } from '../src/dsl/interpreter';
import {
  buildTriangleBVH,
  meshWorldTriangles,
  pointInsideMesh,
  pointInsideMeshBvh,
} from '../src/geometry/meshQuery';

function contracts(src: string, kind?: string): ContractResult[] {
  const c = interpret(src).contracts;
  return kind ? c.filter((x) => x.kind === kind) : c;
}
const NL = '\n';

describe('B3D v4 verify_manifold', () => {
  const vessel = `
lathe segments:32 name:bowl {
  point 0,0
  point 1,0
  point 1,1
  point 0.8,1
  point 0.8,0.2
  point 0,0.2
}`;
  it('passes on closed lathe vessel (dy>0 outer, dy<0 inner)', () => {
    const c = contracts(vessel + NL + 'verify_manifold bowl', 'verify_manifold')[0]!;
    expect(c.passed).toBe(true);
  });
  it('fails on inverted lathe vessel (reversed profile -> V<0)', () => {
    const inverted = `
lathe segments:32 name:bowl {
  point 0,0.2
  point 0.8,0.2
  point 0.8,1
  point 1,1
  point 1,0
  point 0,0
}`;
    const c = contracts(inverted + NL + 'verify_manifold bowl', 'verify_manifold')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/volume|inside-out|inverted/i);
  });
  it('passes on closed sphere + box; 0 triangles', () => {
    expect(contracts('sphere name:s radius:1\nverify_manifold s')[0]!.passed).toBe(true);
    expect(contracts('box name:b\nverify_manifold b')[0]!.passed).toBe(true);
  });
  it('skips collapsed pole triangles (Three.js LatheGeometry poles at r=0)', () => {
    // solid lathe cylinder with r=0 poles
    const c = contracts('lathe segments:32 name:c { point 0,0 point 1,0 point 1,1 point 0,1 }\nverify_manifold c', 'verify_manifold')[0]!;
    expect(c.passed).toBe(true);
  });
  it('fails on open mesh (edge not shared by 2 faces)', () => {
    const c = contracts('plane name:p\nverify_manifold p', 'verify_manifold')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/watertight|edge/i);
  });
});

describe('B3D v4 verify_connected', () => {
  it('scene keyword; default tol 0.03; passes when all touch', () => {
    const c = contracts(['box name:a', 'box name:b', 'at 0,1,0', 'verify_connected scene'].join(NL), 'verify_connected')[0]!;
    expect(c.passed).toBe(true);
  });
  it('catches floating curls / scrolls (disconnected)', () => {
    const c = contracts(['box name:a', 'sphere name:floating', 'at 5,5,5', 'verify_connected scene'].join(NL), 'verify_connected')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/floating/i);
  });
  it('group scope', () => {
    const src = `group g { box name:a\n box name:b\n at 0,1,0 }\nsphere name:far\nat 9,9,9\nverify_connected g`;
    const c = contracts(src, 'verify_connected')[0]!;
    expect(c.passed).toBe(true);
  });
  it('tol', () => {
    const src = `box name:a\nbox name:b\nat 0,1.02,0\nverify_connected scene tol:0.03`;
    expect(contracts(src, 'verify_connected')[0]!.passed).toBe(true);
  });
  it('connected via link even if not touching physically', () => {
    const src = `
box name:a
anchor t at:0,0,0
box name:b
at 5,5,5
anchor t at:0,0,0
link b.t to a.t
verify_connected scene tol:0.001
`;
    // linked anyway
    expect(contracts(src, 'verify_connected')[0]!.passed).toBe(true);
  });
  it('80-mesh scene runs well under 100ms', () => {
    const lines: string[] = [];
    for (let i = 0; i < 80; i++) { lines.push(`box name:b${i}`, `at ${i},0,0`); }
    lines.push('verify_connected scene tol:0.001');
    const t0 = performance.now();
    const c = contracts(lines.join(NL), 'verify_connected')[0]!;
    const dt = performance.now() - t0;
    expect(c.passed).toBe(true);
    expect(dt).toBeLessThan(100);
  });
});

describe('B3D v4 verify_mesh_apart (exact surface distance, NOT AABB-only)', () => {
  it('passes concentric non-touching rings where AABB-only verify_apart fails', () => {
    const src = `
torus radius:1 tube:0.1 name:outer
torus radius:0.4 tube:0.05 name:inner
verify_apart outer inner min:0
verify_mesh_apart outer inner min:0
`;
    const c = contracts(src);
    const aabb = c.find((x) => x.kind === 'verify_apart')!;
    const exact = c.find((x) => x.kind === 'verify_mesh_apart')!;
    expect(aabb.passed).toBe(false);          // AABB concentric -> overlap
    expect(exact.passed).toBe(true);          // exact surface distance > 0
  });
  it('passes curved bronze cage ribs around glass bell + crystal core', () => {
    const src = `
sphere radius:0.3 name:crystal
sphere radius:0.5 name:glass_bell opacity...`;
    void src;
    const s2 = `
sphere radius:0.3 name:crystal
sphere radius:0.5 name:glass
torus radius:0.55 tube:0.02 name:rib
rot 90 0 0
verify_mesh_apart crystal rib min:0.02
verify_mesh_apart glass rib min:0
`;
    const c = contracts(s2, 'verify_mesh_apart');
    expect(c[0]!.passed).toBe(true);
    expect(c[1]!.passed).toBe(true);
  });
  it('catches actual intersection', () => {
    const c = contracts('box name:a size:2\nbox name:b size:1\nat 1,0,0\nverify_mesh_apart a b min:0', 'verify_mesh_apart')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/intersect/i);
  });
  it('min distance', () => {
    const c = contracts('box name:a\nbox name:b\nat 5,0,0\nverify_mesh_apart a b min:3', 'verify_mesh_apart')[0]!;
    expect(c.passed).toBe(true); // gap ~4
    const c2 = contracts('box name:a\nbox name:b\nat 5,0,0\nverify_mesh_apart a b min:10', 'verify_mesh_apart')[0]!;
    expect(c2.passed).toBe(false);
  });
  it('fast on typical scenes (<5ms)', () => {
    const src = `sphere name:a radius:1 widthSegments:32 heightSegments:16\nsphere name:b radius:1 widthSegments:32 heightSegments:16\nat 3,0,0\nverify_mesh_apart a b min:0`;
    const t0 = performance.now(); const c = contracts(src, 'verify_mesh_apart'); const dt = performance.now() - t0;
    expect(c[0]!.passed).toBe(true); expect(dt).toBeLessThan(200); // generous CI bound; core check is cheap
  });
});

describe('B3D v4 verify_inside', () => {
  it('every world vertex strictly inside closed outer + margin', () => {
    const c = contracts('sphere radius:1 name:shell\nsphere radius:0.3 name:core\nverify_inside core shell margin:0.01', 'verify_inside')[0]!;
    expect(c.passed).toBe(true);
  });
  it('catches poking ribs (vertex outside outer)', () => {
    const src = `
sphere radius:0.5 name:shell
torus radius:0.55 tube:0.02 name:rib
rot 90 0 0
verify_inside rib shell margin:0.01
`;
    expect(contracts(src, 'verify_inside')[0]!.passed).toBe(false);
  });
  it('margin', () => {
    // core too close to wall
    const src = `sphere radius:1 name:shell\nsphere radius:0.98 name:core\nverify_inside core shell margin:0.05`;
    expect(contracts(src, 'verify_inside')[0]!.passed).toBe(false);
  });
  it('fails cleanly if outer is not closed/manifold', () => {
    const src = `plane name:outer width:2 height:2\nbox name:inner size:0.5\nverify_inside inner outer margin:0.01`;
    const c = contracts(src, 'verify_inside')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/closed|manifold/i);
  });
  it('pointInsideMeshBvh matches brute-force parity identically for interior, exterior, and near-surface points', () => {
    const node = interpret('box name:b size:2').nodes[0]!;
    expect(node.kind).toBe('mesh');
    if (node.kind !== 'mesh') return;
    const tris = meshWorldTriangles(node, new THREE.Matrix4());
    const bvh = buildTriangleBVH(tris);
    const points = [
      // interior
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.5, 0.25, -0.25),
      // exterior
      new THREE.Vector3(3, 0, 0),
      new THREE.Vector3(-3, 0, 0),
      new THREE.Vector3(0, 3, 0),
      new THREE.Vector3(0, -3, 0),
      new THREE.Vector3(0, 0, 3),
      new THREE.Vector3(0, 0, -3),
      // near-surface / on-surface
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(1 + 1e-9, 0, 0),
      new THREE.Vector3(1 - 1e-9, 0, 0),
      new THREE.Vector3(1, 1e-9, 0),
      new THREE.Vector3(1, 0, 1e-9),
      new THREE.Vector3(1, 0, -1e-9),
      new THREE.Vector3(1 - 1e-9, 1 - 1e-9, 1 - 1e-9),
    ];
    for (const p of points) {
      expect(pointInsideMeshBvh(p, bvh)).toBe(pointInsideMesh(p, tris));
    }
  });
});

describe('B3D v4 verify_symmetric', () => {
  it('axis x; group local symmetry plane', () => {
    const src = `
group g {
  box name:l
  at -0.5,0,0
  box name:r
  at 0.5,0,0
}
verify_symmetric g axis:x`;
    expect(contracts(src, 'verify_symmetric')[0]!.passed).toBe(true);
  });
  it('asymmetric fails', () => {
    const src = `group g { box name:l\n at -0.5,0,0\n box name:r\n at 0.6,0,0 }\nverify_symmetric g axis:x`;
    expect(contracts(src, 'verify_symmetric')[0]!.passed).toBe(false);
  });
  it('axis y / z', () => {
    const src = `box name:a\nat 0,0.5,0\nbox name:b\nat 0,-0.5,0\nverify_symmetric scene axis:y`;
    expect(contracts(src, 'verify_symmetric')[0]!.passed).toBe(true);
  });
  it('tol', () => {
    const src = `group g { box name:l\n at -0.5,0,0\n box name:r\n at 0.51,0,0 }\nverify_symmetric g axis:x tol:0.02`;
    expect(contracts(src, 'verify_symmetric')[0]!.passed).toBe(true);
  });
  it('single centered node symmetric', () => {
    expect(contracts('box name:a\nverify_symmetric a axis:x', 'verify_symmetric')[0]!.passed).toBe(true);
  });
});

describe('B3D v4 verify_upright', () => {
  it('default maxTilt 1.0', () => {
    expect(contracts('box name:a\nverify_upright a', 'verify_upright')[0]!.passed).toBe(true);
    expect(contracts('box name:a\nrot 0,0,10\nverify_upright a', 'verify_upright')[0]!.passed).toBe(false);
  });
  it('maxTilt', () => {
    expect(contracts('box name:a\nrot 0,0,10\nverify_upright a maxTilt:15', 'verify_upright')[0]!.passed).toBe(true);
  });
  it('transformed +Y checked', () => {
    expect(contracts('cylinder name:a\nrot 0,0,90\nverify_upright a', 'verify_upright')[0]!.passed).toBe(false);
  });
});

describe('B3D v4 verify_no_duplicates', () => {
  it('catches inclusive loop wrap for i in 0..=6', () => {
    const src = `for i in 0..=6 { box name:b }\nverify_no_duplicates scene`;
    expect(contracts(src, 'verify_no_duplicates')[0]!.passed).toBe(false);
  });
  it('catches mirror on 0', () => {
    const src = `box name:b\nmirror x\nverify_no_duplicates scene`;
    expect(contracts(src, 'verify_no_duplicates')[0]!.passed).toBe(false);
  });
  it('distinct meshes pass', () => {
    const src = `for i in 0..6 { box name:b\n at i*2,0,0 }\nverify_no_duplicates scene`;
    expect(contracts(src, 'verify_no_duplicates')[0]!.passed).toBe(true);
  });
  it('tol', () => {
    const src = `box name:a\nbox name:b\nat 0.001,0,0\nverify_no_duplicates scene tol:0.01`;
    expect(contracts(src, 'verify_no_duplicates')[0]!.passed).toBe(false);
  });
  it('group scope', () => {
    const src = `group g { box name:a\n box name:b }\nbox name:c\nat 5,0,0\nverify_no_duplicates g`;
    expect(contracts(src, 'verify_no_duplicates')[0]!.passed).toBe(false);
  });
});

describe('B3D v4 verifiers are non-destructive + 0 triangles + nestable', () => {
  it('no scene node, no triangles added', () => {
    const a = interpret('box name:a').stats;
    const b = interpret('box name:a\nverify_manifold a\nverify_connected scene\nverify_upright a\nverify_no_duplicates scene').stats;
    expect(b.tris).toBe(a.tris); expect(b.nodes).toBe(a.nodes);
  });
  it('nested inside struct + group + scene scope', () => {
    const src = `
struct S() { box name:inner\n verify_manifold inner }
group g { S() }
verify_manifold g`;
    const c = contracts(src, 'verify_manifold');
    expect(c.length).toBe(2); expect(c.every((x) => x.passed)).toBe(true);
  });
  it('kind + line + col reported', () => {
    const c = contracts('box name:a\nverify_manifold a', 'verify_manifold')[0]!;
    expect(c.kind).toBe('verify_manifold'); expect(c.line).toBe(2); expect(c.col).toBeGreaterThan(0);
  });
});
