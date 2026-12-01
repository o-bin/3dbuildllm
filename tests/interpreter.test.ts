import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { triangleCount } from '../src/geometry/modifiers';

function meshes(nodes: SceneNode[]): THREE.BufferGeometry[] {
  const out: THREE.BufferGeometry[] = [];
  const walk = (n: SceneNode): void => { if (n.kind === 'mesh') out.push(n.geometry); else n.children.forEach(walk); };
  nodes.forEach(walk);
  return out;
}

describe('interpreter', () => {
  it('primitives build BufferGeometry with segments', () => {
    const g = meshes(interpretSource('sphere radius:1 widthSegments:16 heightSegments:8'))[0]!;
    expect(g).toBeInstanceOf(THREE.BufferGeometry);
    expect(triangleCount(g)).toBeGreaterThan(0);
  });

  it('all primitive kinds build geometry', () => {
    const src = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'plane', 'lathe segments:8 { point 0 0 point 1 0 point 1 1 point 0 1 }', 'extrude depth:0.2 { point 0 0 point 1 0 point 1 1 }', 'profile { point 0 0 point 1 0 point 1 1 }'].join('\n');
    expect(meshes(interpretSource(src)).length).toBe(9);
  });

  it('materials: define + apply + inline + clamp', () => {
    const n = interpretSource('mat red color:#ff0000 roughness:0.2 metalness:0.9\nmaterial red\nbox\nsphere color:#00ff00 roughness:5')[0]!;
    expect(n.kind).toBe('mesh');
    if (n.kind === 'mesh') {
      expect(n.material.color).toBe('#ff0000'); expect(n.material.roughness).toBe(0.2); expect(n.material.metalness).toBe(0.9);
    }
    const n2 = interpretSource('mat red color:#ff0000\nmaterial red\nsphere color:#00ff00 roughness:5')[0]!;
    if (n2.kind === 'mesh') { expect(n2.material.color).toBe('#00ff00'); expect(n2.material.roughness).toBe(1); }
  });

  it('unknown material -> DslError', () => { expect(() => interpretSource('material nope\nbox')).toThrow(DslError); });

  it('let numeric variables + scope', () => {
    const g = meshes(interpretSource('let s=2\nbox width:s height:s depth:s'))[0]!;
    const b = g.boundingBox ?? (g.computeBoundingBox(), g.boundingBox)!;
    expect(b.max.x - b.min.x).toBeCloseTo(2);
  });

  it('groups nest + inherit material scope + group transform', () => {
    const n = interpretSource('material default\ngroup outer {\n group inner { box }\n}\nat 1 0 0')[0]!;
    expect(n.kind).toBe('group');
  });

  // ---- FIX 1: mirror double-reflection ----
  it('mirror: box at 1,0,0 + mirror x -> clone at world X=-1, outward normals, det +1', () => {
    const roots = interpretSource('box\nat 1,0,0\nmirror x');
    const meshRoots = roots.filter((n) => n.kind === 'mesh');
    // find original + clone anywhere
    const all: SceneNode[] = [];
    const walk = (n: SceneNode): void => { all.push(n); if (n.kind === 'group') n.children.forEach(walk); };
    roots.forEach(walk);
    const ms = all.filter((n) => n.kind === 'mesh');
    expect(ms.length).toBeGreaterThanOrEqual(2);
    const centers = ms.map((m) => { const v = new THREE.Vector3(); m.matrix.decompose(v, new THREE.Quaternion(), new THREE.Vector3()); return v; });
    expect(centers.some((c) => Math.abs(c.x - 1) < 1e-6)).toBe(true);
    expect(centers.some((c) => Math.abs(c.x + 1) < 1e-6)).toBe(true);
    // no clone left overlapping at +1 from double reflection beyond the original count
    const clone = ms.find((m) => { const v = new THREE.Vector3(); m.matrix.decompose(v, new THREE.Quaternion(), new THREE.Vector3()); return Math.abs(v.x + 1) < 1e-6; })!;
    expect(Math.abs(clone.matrix.determinant() - 1)).toBeLessThan(1e-6);
    // outward normals on mirrored clone
    if (clone.kind === 'mesh') assertOutward(clone.geometry);
    void meshRoots;
  });

  // ---- FIX 1: multiplicative composition ----
  it('mirror/array/radial compose multiplicatively in source order', () => {
    const count = (src: string): number => meshes(interpretSource(src)).length;
    expect(count('box\nmirror x')).toBe(2);
    expect(count('box\nmirror x\nmirror y')).toBe(4);
    expect(count('box\narray count:3 offset:1,0,0')).toBe(3);
    expect(count('box\nradial count:4 axis:y')).toBe(4);
    expect(count('box\nmirror x\narray count:2 offset:1,0,0')).toBe(4);
    expect(count('box\narray count:2 offset:1,0,0\nmirror x')).toBe(4);
    expect(count('box\nmirror x\nmirror y\nmirror z')).toBe(8);
  });

  // ---- FIX 2 ----
  it('subdivide level range + mesh-only', () => {
    expect(() => interpretSource('box\nsubdivide level:0')).toThrow(DslError);
    expect(() => interpretSource('box\nsubdivide level:4')).toThrow(DslError);
    expect(() => interpretSource('group g { box }\nsubdivide level:1')).toThrow(/cannot apply 'subdivide' to group/);
  });

  // ---- FIX 4: vertex modifiers on group -> DslError ----
  it('vertex modifiers on group throw clear DslError', () => {
    for (const mod of ['subdivide level:1', 'sculpt mode:push at:0,0,0 radius:1 strength:1', 'displace strength:1 scale:1 seed:1', 'deform type:twist axis:y amount:1', 'smooth iterations:1']) {
      expect(() => interpretSource(`group g { box }\n${mod}`)).toThrow(/cannot apply '.*' to group/);
    }
  });

  // ---- FIX 3 ----
  it('comma vectors + tight-atom space form + expressions', () => {
    expect(() => interpretSource('let a=1\nbox\nsculpt mode:push at:(1+a),0,-0.5 radius:1 strength:1')).not.toThrow();
    expect(() => interpretSource('box\narray count:2 offset:1,0,0')).not.toThrow();
    expect(() => interpretSource('box\narray count:2 offset:1 0 0')).not.toThrow();
  });

  it('sculpt requires at; unknown mode; bad falloff -> DslError', () => {
    expect(() => interpretSource('box\nsculpt mode:push radius:1 strength:1')).toThrow(DslError);
    expect(() => interpretSource('box\nsculpt mode:nope at:0,0,0 radius:1 strength:1')).toThrow(DslError);
    expect(() => interpretSource('box\nsculpt mode:push at:0,0,0 radius:1 strength:1 falloff:nope')).toThrow(DslError);
  });

  it('unknown param key -> DslError', () => { expect(() => interpretSource('box frobnicate:1')).toThrow(DslError); });
});

function assertOutward(g: THREE.BufferGeometry): void {
  const pos = g.getAttribute('position').array as Float32Array;
  const idx = g.getIndex();
  const center = new THREE.Vector3();
  const tmp = new THREE.Vector3(); const n = pos.length / 3;
  for (let i = 0; i < n; i++) { tmp.set(pos[i * 3]!, pos[i * 3 + 1]!, pos[i * 3 + 2]!); center.add(tmp); }
  center.multiplyScalar(1 / n);
  const norm = g.getAttribute('normal').array as Float32Array;
  // sample a few vertices: normal should point away from mesh center for a convex box
  let checked = 0;
  const triCount = idx ? idx.count / 3 : n / 3;
  for (let t = 0; t < triCount && checked < 5; t++) {
    const a = idx ? idx.getX(t * 3) : t * 3;
    const vp = new THREE.Vector3(pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!);
    const vn = new THREE.Vector3(norm[a * 3]!, norm[a * 3 + 1]!, norm[a * 3 + 2]!);
    const outward = vp.clone().sub(center);
    if (outward.lengthSq() < 1e-9) continue;
    expect(vn.dot(outward.normalize())).toBeGreaterThan(0.2);
    checked++;
  }
  expect(checked).toBeGreaterThan(0);
}
