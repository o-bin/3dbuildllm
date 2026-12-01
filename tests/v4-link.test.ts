import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, anchorWorld, anchorWorldDir, anchorWorldUp, worldMatrix, worldBBox, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

function find(nodes: SceneNode[], name: string): SceneNode | undefined {
  for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } }
  return undefined;
}
const approx = (v: THREE.Vector3, x: number, y: number, z: number, eps = 1e-4): void => {
  expect(v.x).toBeCloseTo(x, eps); expect(v.y).toBeCloseTo(y, eps); expect(v.z).toBeCloseTo(z, eps);
};

describe('B3D v4 link: rigid translation + quaternion alignment', () => {
  it('align:none (default): pure translation, source anchor world pos == target', () => {
    const r = interpret(`
box name:a
anchor t at:0,1,0
box name:b
anchor t at:0,1,0
at 5,2,3
link a.t to b.t
`);
    const a = find(r.nodes, 'a')!; const b = find(r.nodes, 'b')!;
    approx(anchorWorld(a, 't'), anchorWorld(b, 't').x, anchorWorld(b, 't').y, anchorWorld(b, 't').z);
    expect(anchorWorld(a, 't').distanceTo(anchorWorld(b, 't'))).toBeLessThan(1e-6);
  });

  it('at:x,y,z target', () => {
    const r = interpret('box name:a\nanchor t at:0,0,0\nlink a.t to at:3,4,5');
    approx(anchorWorld(find(r.nodes, 'a')!, 't'), 3, 4, 5);
  });

  it('align:opposite: source.dir == -target.dir + dist==0', () => {
    const r = interpret(`
cylinder radius:0.1 height:0.5 name:a
anchor tip at:0,0.25,0 dir:0,1,0 up:0,0,1
cylinder radius:0.1 height:0.5 name:b
anchor tip at:0,0.25,0 dir:0,1,0 up:0,0,1
at 0,5,0
link a.tip to b.tip align:opposite
`);
    const a = find(r.nodes, 'a')!; const b = find(r.nodes, 'b')!;
    expect(anchorWorldDir(a, 'tip').dot(anchorWorldDir(b, 'tip'))).toBeCloseTo(-1, 5);
    expect(anchorWorld(a, 'tip').distanceTo(anchorWorld(b, 'tip'))).toBeLessThan(1e-6);
    // up aligned
    expect(anchorWorldUp(a, 'tip').dot(anchorWorldUp(b, 'tip'))).toBeCloseTo(1, 5);
  });

  it('align:parallel: source.dir == +target.dir + dist==0', () => {
    const r = interpret(`
box name:a
anchor t at:1,1,1 dir:1,0,0 up:0,1,0
box name:b
anchor t at:1,1,1 dir:0,0,1 up:0,1,0
at 3,0,0
link a.t to b.t align:parallel
`);
    const a = find(r.nodes, 'a')!; const b = find(r.nodes, 'b')!;
    expect(anchorWorldDir(a, 't').dot(anchorWorldDir(b, 't'))).toBeCloseTo(1, 5);
    expect(anchorWorld(a, 't').distanceTo(anchorWorld(b, 't'))).toBeLessThan(1e-6);
  });

  it('align:opposite rotates around source anchor then translates', () => {
    // source anchor at +X, dir +X; target dir +X; opposite => rotate 180 then snap
    const r = interpret(`
box name:a
anchor t at:1,0,0 dir:1,0,0 up:0,1,0
box name:b
anchor t at:0,0,0 dir:1,0,0 up:0,1,0
at 10,0,0
link a.t to b.t align:opposite
`);
    const a = find(r.nodes, 'a')!; const b = find(r.nodes, 'b')!;
    expect(anchorWorldDir(a, 't').dot(anchorWorldDir(b, 't'))).toBeCloseTo(-1, 5);
    expect(anchorWorld(a, 't').distanceTo(anchorWorld(b, 't'))).toBeLessThan(1e-6);
  });

  // ============ CRITICAL SUBTREE RULE ============
  it('SUBTREE RULE: `link lantern.cap.top_socket ...` transforms OUTERMOST named owner `lantern`, NOT inner `cap`', () => {
    const r = interpret(`
group lantern {
  cylinder radius:0.2 height:0.4 name:cap
  anchor top_socket at:0,0.2,0
  sphere radius:0.1 name:bulb
}
box name:target
anchor t at:0,0,0
at 7,0,0
link lantern.cap.top_socket to target.t
`);
    const lantern = find(r.nodes, 'lantern')!;
    const cap = find(r.nodes, 'cap')!;
    const target = find(r.nodes, 'target')!;
    // whole lantern moved so cap.top_socket coincides with target.t at (7,0,0)
    expect(anchorWorld(cap, 'top_socket').distanceTo(anchorWorld(target, 't'))).toBeLessThan(1e-6);
    // cap NOT detached from lantern: still a child of lantern; its local matrix unchanged
    expect(cap.kind).toBe('mesh');
    expect((lantern as { children: SceneNode[] }).children).toContain(cap);
    // cap's own local transform preserved (still nested), not re-parented to scene
    const capLocalPos = new THREE.Vector3().setFromMatrixPosition(cap.matrix);
    approx(capLocalPos, 0, 0, 0);
    // inner child still attached to lantern subtree (findable)
    expect(find([lantern], 'cap')).toBeTruthy();
    expect(find([lantern], 'bulb')).toBeTruthy();
  });

  it('nested `node.child.anchor` source resolves anchor on child but moves outermost named node', () => {
    const r = interpret(`
group lantern {
  cylinder radius:0.2 height:0.4 name:cap
  anchor top at:0,0.2,0
}
link lantern.cap.top to at:0,5,0
`);
    const lantern = find(r.nodes, 'lantern')!; const cap = find(r.nodes, 'cap')!;
    approx(anchorWorld(cap, 'top'), 0, 5, 0);
    // cap local matrix unchanged
    approx(new THREE.Vector3().setFromMatrixPosition(cap.matrix), 0, 0, 0);
    void lantern;
  });

  it('sourceRef `node.child.anchor` + targetRef `node.child.anchor`', () => {
    const r = interpret(`
struct Lantern() {
  group cap {
    cylinder radius:0.2 height:0.4 name:capmesh
    anchor top_socket at:0,0.2,0
  }
}
Lantern(name:lantern)
struct Crown() {
  cylinder radius:0.1 height:0.1 name:ring
  anchor socket at:0,0,0
}
Crown(name:crown)
link lantern.cap.capmesh.top_socket to crown.ring.socket
`);
    const lantern = find(r.nodes, 'lantern')!; const capmesh = find(r.nodes, 'capmesh')!; const ring = find(r.nodes, 'ring')!;
    expect(anchorWorld(capmesh, 'top_socket').distanceTo(anchorWorld(ring, 'socket'))).toBeLessThan(1e-6);
    void lantern;
  });

  it('unknown link source -> DslError', () => {
    expect(() => interpret('link nope.x to at:0,0,0')).toThrow(DslError);
  });
  it('unknown link target -> DslError', () => {
    expect(() => interpret('box name:a\nlink a to nope.x')).toThrow(DslError);
  });
  it('link source `at:x,y,z` (no owner) -> DslError', () => {
    expect(() => interpret('box name:a\nlink at:0,0,0 to a')).toThrow(DslError);
  });
});

describe('B3D v4 link_span: auto-bridging / stretching struts', () => {
  it('centers at (A+B)/2, orients local axis onto normalize(B-A), scales axial dim', () => {
    const A = new THREE.Vector3(1, 0.5, -2); const B = new THREE.Vector3(4, 3, 1); // arbitrary 3D diagonal
    const src = `
cylinder radius:0.05 height:1 name:strut
link_span strut from at:${A.x},${A.y},${A.z} to at:${B.x},${B.y},${B.z} axis:y
`;
    const r = interpret(src);
    const bar = find(r.nodes, 'strut')!;
    const wm = worldMatrix(bar);
    const origin = new THREE.Vector3().applyMatrix4(wm);
    const mid = A.clone().add(B).multiplyScalar(0.5); const len = A.distanceTo(B);
    // world bbox center == mid
    const bb = worldBBox(bar);
    const center = bb.min.clone().add(bb.max).multiplyScalar(0.5);
    approx(center, mid.x, mid.y, mid.z, 1e-3);
    // local +Y axis -> normalize(B-A)
    const up = new THREE.Vector3(0, 1, 0); const ax = up.clone().applyMatrix4(wm).sub(origin.clone().applyMatrix4(wm)).normalize();
    // hmm origin moves; recompute via upper-3x3
    const m3 = new THREE.Matrix3().setFromMatrix4(wm); const axisWorld = up.clone().applyMatrix3(m3).normalize();
    const d = B.clone().sub(A).normalize();
    expect(axisWorld.distanceTo(d)).toBeLessThan(1e-4);
    void ax; void origin;
    // axial scale == len (cylinder height 1 local; world extent along axis ~= len)
    // measure centerline endpoints:
    const p0 = new THREE.Vector3(0, -0.5, 0).applyMatrix4(wm); const p1 = new THREE.Vector3(0, 0.5, 0).applyMatrix4(wm);
    expect(p0.distanceTo(p1)).toBeCloseTo(len, 2);
  });

  it('default axis:y; explicit axis:x for boxes', () => {
    const r = interpret(`
box width:1 height:1 depth:1 name:bar
link_span bar from at:0,0,0 to at:5,0,0 axis:x
`);
    const bar = find(r.nodes, 'bar')!; const m3 = new THREE.Matrix3().setFromMatrix4(worldMatrix(bar));
    const ax = new THREE.Vector3(1, 0, 0).applyMatrix3(m3).normalize();
    approx(ax, 1, 0, 0);
    // world axial extent along X == 5
    const bb = worldBBox(bar); expect(bb.max.x - bb.min.x).toBeGreaterThan(4.9);
  });

  it('non-centered local bbox centers accurately (fix #3): lathe from 0..1', () => {
    const r = interpret(`
lathe segments:16 name:strut { point 0,0 point 0.05,0 point 0.05,1 point 0,1 }
link_span strut from at:1,2,3 to at:4,6,3 axis:y
`);
    const bar = find(r.nodes, 'strut')!; const bb = worldBBox(bar);
    const center = bb.min.clone().add(bb.max).multiplyScalar(0.5);
    const mid = new THREE.Vector3(2.5, 4, 3);
    expect(center.distanceTo(mid)).toBeLessThan(0.06); // within tube radius
  });

  it('rejects zero-length span < 1e-6 with DslError', () => {
    expect(() => interpret('cylinder name:bar\nlink_span bar from at:1,1,1 to at:1,1,1')).toThrow(DslError);
    expect(() => interpret('cylinder name:bar\nlink_span bar from at:1,1,1 to at:1.0000001,1,1')).toThrow(DslError);
  });
});
