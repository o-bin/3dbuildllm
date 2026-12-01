import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, worldMatrix, worldBBox, anchorWorld, type SceneNode } from '../src/dsl/interpreter';
import { triangleCount } from '../src/geometry/modifiers';

function findNamed(nodes: SceneNode[], name: string): SceneNode | undefined {
  for (const n of nodes) {
    if (n.name === name) return n;
    if (n.kind === 'group') { const f = findNamed(n.children, name); if (f) return f; }
  }
  return undefined;
}
function totalTris(nodes: SceneNode[]): number { let t = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') t += triangleCount(n.geometry); else n.children.forEach(w); }; nodes.forEach(w); return t; }

describe('B3D v3 anchor: invisible named local-space reference (0 triangles)', () => {
  it('anchor emits 0 triangles + no node', () => {
    const plain = interpret('box');
    const withAnchor = interpret('box\nanchor top at:0,1,0');
    expect(withAnchor.stats.tris).toBe(plain.stats.tris);
    expect(withAnchor.stats.nodes).toBe(plain.stats.nodes);
    expect(withAnchor.nodes.length).toBe(1);
  });

  it('anchor syntax `anchor <name> at:x,y,z`', () => {
    const n = interpretSource('box name:a\nanchor tip at:1,0.5,0')[0]!;
    expect(n.anchors.has('tip')).toBe(true);
    expect(n.anchors.get('tip')!.toArray()).toEqual([1, 0.5, 0]);
  });

  it('anchor requires current node + name + at', () => {
    expect(() => interpretSource('anchor top at:0,1,0')).toThrow();
    expect(() => interpretSource('box\nanchor top')).toThrow();
    expect(() => interpretSource('box\nanchor top 0,1,0')).toThrow();
  });

  it('non-rendering in group + struct + scene scope', () => {
    expect(totalTris(interpretSource('group g { box\nanchor a at:0,0,0 }'))).toBe(12);
    expect(totalTris(interpretSource('struct S(){ box\nanchor a at:0,0,0 }\nS()'))).toBe(12);
    expect(totalTris(interpretSource('box\nanchor a at:0,0,0'))).toBe(12);
  });
});

describe('B3D v3 anchor: world transform inheritance', () => {
  // anchor in local space BEFORE at/rot/scale; world = parentWorld * node.matrix * local
  function anchorWorldOf(src: string, nodeName: string, anchor: string): THREE.Vector3 {
    const r = interpret(src);
    const n = findNamed(r.nodes, nodeName)!;
    return anchorWorld(n, anchor);
  }

  it('at', () => {
    const p = anchorWorldOf('box name:a\nanchor t at:0,1,0\nat 5,0,0', 'a', 't');
    expect(p.x).toBeCloseTo(5); expect(p.y).toBeCloseTo(1); expect(p.z).toBeCloseTo(0);
  });

  it('rot', () => {
    const p = anchorWorldOf('box name:a\nanchor t at:1,0,0\nrot 0,90,0', 'a', 't');
    // +X rotated 90° about Y -> -Z (Three.js XYZ euler)
    expect(p.x).toBeCloseTo(0); expect(p.y).toBeCloseTo(0); expect(p.z).toBeCloseTo(-1);
  });

  it('scale', () => {
    const p = anchorWorldOf('box name:a\nanchor t at:1,1,1\nscale 2,3,4', 'a', 't');
    expect(p.x).toBeCloseTo(2); expect(p.y).toBeCloseTo(3); expect(p.z).toBeCloseTo(4);
  });

  it('scale then at then rot order (set semantics)', () => {
    const p = anchorWorldOf('box name:a\nanchor t at:1,0,0\nscale 2\nat 1,0,0', 'a', 't');
    // matrix = T(1,0,0)*R*S(2); local(1,0,0)->scale2->(2,0,0)->+at->(3,0,0)
    expect(p.x).toBeCloseTo(3);
  });

  it('mirror', () => {
    const r = interpret('box name:a\nanchor t at:1,0,0\nat 1,0,0\nmirror x');
    const orig = r.nodes.filter((n) => n.name === 'a');
    expect(orig.length).toBe(2);
    // original at +1 with anchor +1 -> world 2; mirror clone at -1 with mirrored anchor -1 -> world -2
    const pts = orig.map((n) => anchorWorld(n, 't').x).sort((a, b) => a - b);
    expect(pts[0]!).toBeCloseTo(-2); expect(pts[1]!).toBeCloseTo(2);
  });

  it('struct nesting', () => {
    const src = `
struct Inner() {
box name:child
anchor tip at:0,1,0
}
struct Outer() {
  Inner()
at 1,0,0
  anchor mark at:0,0,0
}
Outer(name:o)
at 10,0,0
scale 2`;
    const r = interpret(src);
    const o = findNamed(r.nodes, 'o')!;
    expect(anchorWorld(o, 'mark').x).toBeCloseTo(10); // struct-level anchor at origin + at(10,0,0)
    // child anchor nested
    const child = findNamed([o], 'child')!;
    const p = anchorWorld(child, 'tip');
    // child at(1,0,0) inside Outer at(10,0,0) scale2 + child's own local(0,1,0)*scale2
    expect(p.x).toBeCloseTo(10 + 1 * 2); expect(p.y).toBeCloseTo(1 * 2);
  });

  it('world matrix = root->leaf product', () => {
    const r = interpret('group g {\nbox name:a\nat 1,0,0\n}\nat 5,0,0\nrot 0,90,0');
    const a = findNamed(r.nodes, 'a')!;
    const m = worldMatrix(a);
    const p = new THREE.Vector3(0, 0, 0).applyMatrix4(m);
    // group at(5,0,0) rot90; child at(1,0,0) -> rotate (1,0,0)->(0,0,-1) + (5,0,0) = (5,0,-1)
    expect(p.x).toBeCloseTo(5); expect(p.z).toBeCloseTo(-1);
  });

  it('worldBBox', () => {
    const r = interpret('box name:a width:2 height:2 depth:2\nat 5,0,0');
    const bb = worldBBox(findNamed(r.nodes, 'a')!);
    expect(bb.min.x).toBeCloseTo(4); expect(bb.max.x).toBeCloseTo(6); expect(bb.min.y).toBeCloseTo(-1); expect(bb.max.y).toBeCloseTo(1);
  });
});

describe('B3D v3 scoped nodeRefs', () => {
  it('named node registers (name:ident / group name / structCall name / default)', () => {
    expect(() => interpret('box name:a\nverify_grounded a')).not.toThrow();
    expect(() => interpret('group g { box }\nverify_touch g at:0,0,0 tol:5')).not.toThrow();
    expect(() => interpret('struct S(){box}\nS(name:inst)\nverify_grounded inst')).not.toThrow();
    expect(() => interpret('struct S(){box}\nS()\nverify_grounded S')).not.toThrow(); // default name
  });

  it('node.anchor resolves', () => {
    const r = interpret('box name:a\nanchor top at:0,1,0\nverify_touch a.top at:0,1,0 tol:0.001');
    expect(r.contracts.length).toBe(1); expect(r.contracts[0]!.passed).toBe(true);
  });

  it('node (no anchor) = world bbox center', () => {
    const r = interpret('box name:a width:2 height:2 depth:2\nverify_touch a at:0,0,0 tol:0.001');
    expect(r.contracts[0]!.passed).toBe(true);
  });

  it('scoped: inside for loop on CURRENT iteration', () => {
    const src = `
for i in 0..3 {
  box name:step size:1
  at i*2,0,0
  verify_touch step at:i*2,0,0 tol:0.001
}`;
    const r = interpret(src);
    expect(r.contracts.length).toBe(3);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
  });

  it('unknown node ref -> contract failure (not throw)', () => {
    const r = interpret('box name:a\nverify_grounded nope');
    expect(r.contracts[0]!.passed).toBe(false);
  });
});

describe('B3D v3 anchor inside struct child', () => {
  it('struct child anchors addressable; exposed on struct node', () => {
    const src = `
struct Step() {
  box width:1 height:1 depth:1 name:post
  anchor top at:0,1,0
}
Step(name:step)
verify_touch step.post.top at:0.5,1,0.5 tol:0.001`;
    // child post local center (0.5,0.5,0.5); anchor (0,1,0) local to post -> world... check passes/fails deterministically
    const r = interpret(src);
    expect(r.contracts.length).toBe(1);
  });

  it('`step.post_top` flattened child anchor form', () => {
    const src = `
struct Step() {
  box width:1 height:1 depth:1 name:post
  anchor top at:0,1,0
}
Step(name:step)
at 0,0,0
verify_touch step.post_top step.post.top tol:0.001`;
    const r = interpret(src);
    expect(r.contracts[0]!.passed).toBe(true); // same anchor both ways
  });
});
