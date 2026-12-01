import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpretSource, MAX_CALL_DEPTH, type SceneNode } from '../src/dsl/interpreter';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';

function meshes(nodes: SceneNode[]): THREE.BufferGeometry[] {
  const out: THREE.BufferGeometry[] = [];
  const walk = (n: SceneNode): void => { if (n.kind === 'mesh') out.push(n.geometry); else n.children.forEach(walk); };
  nodes.forEach(walk); return out;
}
function countMeshes(nodes: SceneNode[]): number { return meshes(nodes).length; }

describe('v2 struct definitions', () => {
  it('parses struct def with params + optional defaults', () => {
    const st = parse('struct Bolt(r=0.2, h=0.5, n=8) { box }')[0]!;
    expect(st.kind).toBe('struct');
    if (st.kind === 'struct') {
      expect(st.name).toBe('Bolt');
      expect(st.params.map((p) => p.name)).toEqual(['r', 'h', 'n']);
      expect(st.params[0]!.default).toBeDefined();
      expect(st.params[2]!.default!.kind).toBe('num');
    }
  });
  it('struct with no params + empty body', () => { expect(parse('struct E() {}')[0]!.kind).toBe('struct'); });
  it('duplicate param -> DslError', () => { expect(() => parse('struct X(a,a){box}')).toThrow(DslError); });
  it('struct name collides with keyword -> DslError', () => { expect(() => parse('struct box(){box}')).toThrow(DslError); });
  it('duplicate struct name -> DslError', () => { expect(() => interpretSource('struct X(){box}\nstruct X(){box}')).toThrow(DslError); });
  it('definitions emit no node; hoisted (call before def)', () => {
    expect(interpretSource('X()\nstruct X(){ box }').length).toBe(1);
  });
});

describe('v2 struct calls (node-creating -> group)', () => {
  it('instantiation returns a group node named after struct', () => {
    const n = interpretSource('struct Pin(r=0.1){ cylinder radius:r }\nPin(0.2)')[0]!;
    expect(n.kind).toBe('group');
    expect(n.name).toBe('Pin');
    if (n.kind === 'group') expect(n.children.length).toBe(1);
  });

  it('positional args', () => {
    const g = meshes(interpretSource('struct Q(w=1,h=1,d=1){ box width:w height:h depth:d }\nQ(2,3,4)'))[0]!;
    g.computeBoundingBox();
    expect(g.boundingBox!.max.x - g.boundingBox!.min.x).toBeCloseTo(2);
    expect(g.boundingBox!.max.y - g.boundingBox!.min.y).toBeCloseTo(3);
    expect(g.boundingBox!.max.z - g.boundingBox!.min.z).toBeCloseTo(4);
  });

  it('named args canonical `param:expr`', () => {
    expect(meshes(interpretSource('struct Q(w=1,h=1){ box width:w height:h }\nQ(h:5, w:2)')).length).toBe(1);
    const g = meshes(interpretSource('struct Q(w=1,h=1){ box width:w height:h }\nQ(h:5, w:2)'))[0]!;
    g.computeBoundingBox(); expect(g.boundingBox!.max.x - g.boundingBox!.min.x).toBeCloseTo(2); expect(g.boundingBox!.max.y - g.boundingBox!.min.y).toBeCloseTo(5);
  });

  it('named args forgiving alias `param=expr`', () => {
    const g = meshes(interpretSource('struct Q(w=1,h=1){ box width:w height:h }\nQ(w=2, h=3)'))[0]!;
    g.computeBoundingBox(); expect(g.boundingBox!.max.x - g.boundingBox!.min.x).toBeCloseTo(2); expect(g.boundingBox!.max.y - g.boundingBox!.min.y).toBeCloseTo(3);
  });

  it('mixed positional + named', () => {
    const g = meshes(interpretSource('struct Q(a=1,b=1,c=1){ box width:a height:b depth:c }\nQ(2, c:9)'))[0]!;
    g.computeBoundingBox(); expect(g.boundingBox!.max.x - g.boundingBox!.min.x).toBeCloseTo(2); expect(g.boundingBox!.max.z - g.boundingBox!.min.z).toBeCloseTo(9);
  });

  it('optional `name:ident` names instance (default struct name)', () => {
    expect(interpretSource('struct Q(){box}\nQ(name:hello)')[0]!.name).toBe('hello');
    expect(interpretSource('struct Q(){box}\nQ()')[0]!.name).toBe('Q');
    expect(interpretSource('struct Q(){box}\nQ(name=world)')[0]!.name).toBe('world');
  });

  it('positional-after-named -> DslError', () => { expect(() => interpretSource('struct Q(a=1,b=1){box}\nQ(a:1, 2)')).toThrow(DslError); });
  it('duplicate argument -> DslError', () => { expect(() => interpretSource('struct Q(a=1){box}\nQ(1, a:2)')).toThrow(DslError); expect(() => interpretSource('struct Q(a=1){box}\nQ(a:1,a:2)')).toThrow(DslError); });
  it('unknown named param -> DslError', () => { expect(() => interpretSource('struct Q(a=1){box}\nQ(zz:1)')).toThrow(DslError); });
  it('too many args -> DslError', () => { expect(() => interpretSource('struct Q(a=1){box}\nQ(1,2,3)')).toThrow(DslError); });
  it('missing required arg -> DslError', () => { expect(() => interpretSource('struct Q(a){box width:a}\nQ()')).toThrow(DslError); });
  it('unknown struct -> DslError', () => { expect(() => interpretSource('Nope()')).toThrow(DslError); });

  it('defaults see caller vars + earlier bound params (w, h = w * 2)', () => {
    const g = meshes(interpretSource('let k=3\nstruct Q(w=1, h=w*2, d=h+k){ box width:w height:h depth:d }\nQ(w:4)'))[0]!;
    g.computeBoundingBox();
    expect(g.boundingBox!.max.x - g.boundingBox!.min.x).toBeCloseTo(4);   // w=4
    expect(g.boundingBox!.max.y - g.boundingBox!.min.y).toBeCloseTo(8);   // h=w*2=8
    expect(g.boundingBox!.max.z - g.boundingBox!.min.z).toBeCloseTo(11);  // d=h+k=8+3=11
  });
});

describe('v2 struct body features', () => {
  it('local let + if/else + for + materials + primitives + child groups', () => {
    const src = `
struct Thing(n=4) {
  mat wood color:#8b5a2b roughness:0.9
  material wood
  let r = 0.5
  if n >= 4 { box size:0.1 } else { sphere radius:0.1 }
  for i in 0..n {
    box size:0.05
      at r*cos(360*i/n),0,r*sin(360*i/n)
  }
  group inner { sphere radius:0.05 }
}
Thing(4)`;
    const n = interpretSource(src)[0]!;
    expect(n.kind).toBe('group');
    expect(countMeshes([n])).toBeGreaterThanOrEqual(4 + 1 + 1);
  });

  it('nested struct calls', () => {
    const src = `
struct Inner() { box size:0.2 }
struct Outer() { Inner()
 at 1,0,0 }
Outer()`;
    const n = interpretSource(src)[0]!;
    expect(n.kind).toBe('group');
    if (n.kind === 'group') { expect(n.children.length).toBe(1); expect(n.children[0]!.kind).toBe('group'); }
    expect(countMeshes([n])).toBe(1);
  });

  it('child scope isolation (let/material do not leak)', () => {
    const src = `
let k = 1
struct S() { let k = 99
 box width:k }
S()
box width:k`;
    const r = meshes(interpretSource(src));
    r[1]!.computeBoundingBox(); // box after, width:k where k==1
    expect(r[1]!.boundingBox!.max.x - r[1]!.boundingBox!.min.x).toBeCloseTo(1);
  });

  it('vertex modifiers inside struct apply to inner mesh', () => {
    expect(() => interpretSource('struct S(){ sphere radius:1 widthSegments:8 heightSegments:8\n smooth iterations:1 }\nS()')).not.toThrow();
  });
});

describe('v2 struct + transforms (at/rot/scale/mirror/array/radial)', () => {
  it('at/rot/scale apply to instantiated group', () => {
    const n = interpretSource('struct Q(){box}\nQ()\nat 5,0,0\nrot 0,90,0\nscale 2')[0]!;
    const p = new THREE.Vector3(); n.matrix.decompose(p, new THREE.Quaternion(), new THREE.Vector3());
    expect(p.x).toBeCloseTo(5);
    expect(n.matrix.elements[0]).toBeCloseTo(Math.cos(Math.PI / 2)); // rotated+scaled
  });
  it('mirror on instantiated struct', () => {
    expect(interpretSource('struct Q(){box}\nQ()\nat 1,0,0\nmirror x').length).toBe(2);
  });
  it('array on instantiated struct', () => {
    expect(interpretSource('struct Q(){box}\nQ()\narray count:3 offset:1,0,0').length).toBe(3); // 1 group + 2 cloned groups
    expect(countMeshes(interpretSource('struct Q(){box}\nQ()\narray count:3 offset:1,0,0'))).toBe(3);
  });
  it('radial on instantiated struct', () => {
    expect(countMeshes(interpretSource('struct Q(){box}\nQ()\nradial count:4 axis:y'))).toBe(4);
  });
  it('vertex modifiers NOT allowed on instantiated group', () => {
    expect(() => interpretSource('struct Q(){box}\nQ()\nsubdivide level:1')).toThrow(DslError);
    expect(() => interpretSource('struct Q(){box}\nQ()\nsculpt mode:push at:0,0,0 radius:1 strength:1')).toThrow(DslError);
  });
});

describe('v2 struct recursion guard MAX_CALL_DEPTH=16', () => {
  it('constant is 16', () => { expect(MAX_CALL_DEPTH).toBe(16); });
  it('direct infinite recursion -> DslError with line + col', () => {
    try { interpretSource('struct A() { A() }\nA()'); throw new Error('no'); }
    catch (e) { expect(e).toBeInstanceOf(DslError); expect((e as DslError).line).toBeGreaterThan(0); expect((e as DslError).col).toBeGreaterThan(0); expect((e as DslError).message).toContain('MAX_CALL_DEPTH'); }
  });
  it('mutual recursion -> DslError', () => {
    expect(() => interpretSource('struct A() { B() }\nstruct B() { A() }\nA()')).toThrow(DslError);
  });
  it('recursion that terminates under depth 16 is allowed', () => {
    const src = `
struct F(n=0) {
  if n < 5 { F(n+1) }
}
F()`;
    expect(() => interpretSource(src)).not.toThrow();
  });
});
