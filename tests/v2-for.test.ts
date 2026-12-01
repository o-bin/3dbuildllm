import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpretSource, interpret, isSculptingLoop, boundedRange, MAX_LOOP_ITERS, type SceneNode } from '../src/dsl/interpreter';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';
import { triangleCount } from '../src/geometry/modifiers';

function countMeshes(nodes: SceneNode[]): number {
  let c = 0; const walk = (n: SceneNode): void => { if (n.kind === 'mesh') c++; else n.children.forEach(walk); }; nodes.forEach(walk); return c;
}
function firstMesh(nodes: SceneNode[]): THREE.BufferGeometry {
  let g: THREE.BufferGeometry | undefined; const walk = (n: SceneNode): void => { if (n.kind === 'mesh' && !g) g = n.geometry; else if (n.kind === 'group') n.children.forEach(walk); }; nodes.forEach(walk); return g!;
}
function triCount(nodes: SceneNode[]): number { let t = 0; const walk = (n: SceneNode): void => { if (n.kind === 'mesh') t += triangleCount(n.geometry); else n.children.forEach(walk); }; nodes.forEach(walk); return t; }

describe('v2 for: syntax', () => {
  it('parses `for ident in start..end { }`', () => {
    const st = parse('for i in 0..8 { box }')[0]!;
    expect(st.kind).toBe('for');
    if (st.kind === 'for') { expect(st.name).toBe('i'); expect(st.inclusive).toBe(false); expect(st.step).toBeUndefined(); }
  });
  it('parses `..=` inclusive + `step`', () => {
    const st = parse('for a in 0..360 step 30 { box }')[0]!;
    if (st.kind === 'for') { expect(st.step!.kind).toBe('num'); }
    const inc = parse('for a in 0..=8 { box }')[0]!;
    if (inc.kind === 'for') expect(inc.inclusive).toBe(true);
  });
  it('loop var name cannot be keyword', () => { expect(() => parse('for in in 0..1 { box }')).toThrow(DslError); });
});

describe('v2 for: range semantics', () => {
  it('exclusive `..`', () => { expect(interpretSource('for i in 0..4 { box }').length).toBe(4); });
  it('inclusive `..=`', () => { expect(interpretSource('for i in 0..=4 { box }').length).toBe(5); });
  it('step', () => { expect(interpretSource('for a in 0..360 step 90 { box }').length).toBe(4); expect(interpretSource('for a in 0..=360 step 90 { box }').length).toBe(5); });
  it('numeric/fractional ranges', () => { expect(interpretSource('for t in 0..1 step 0.25 { box }').length).toBe(4); expect(interpretSource('for t in 0..=1 step 0.25 { box }').length).toBe(5); });
  it('numeric expression bounds evaluated once', () => { expect(interpretSource('let n=3\nfor i in 0..n*2 { box }').length).toBe(6); });
  it('descending with negative step', () => { expect(interpretSource('for i in 8..0 step -1 { box }').length).toBe(8); expect(interpretSource('for i in 8..=0 step -1 { box }').length).toBe(9); });
  it('empty range when direction mismatched', () => { expect(interpretSource('for i in 5..0 { box }').length).toBe(0); expect(interpretSource('for i in 0..5 step -1 { box }').length).toBe(0); });
  it('step 0 -> DslError', () => { expect(() => interpretSource('for i in 0..4 step 0 { box }')).toThrow(DslError); });
  it('1e-9 boundary tolerance for float ranges', () => {
    expect(boundedRange(0, 1, 0.1, true, 1, 1).length).toBe(11);   // 0..1 inclusive step .1 -> 11 incl endpoint
    expect(boundedRange(0, 1, 0.1, false, 1, 1).length).toBe(10);  // exclusive -> 10
  });
});

describe('v2 for: scoping', () => {
  it('loop var scoped to block; restores outer', () => {
    expect(() => interpretSource('let i=99\nfor i in 0..3 { box width:i }')).not.toThrow();
    // after loop `i` is outer again
    const r = interpretSource('let i=5\nfor i in 0..3 { box }\nbox width:i');
    expect(r.length).toBe(4);
  });
  it('loop var not visible after loop', () => { expect(() => interpretSource('for i in 0..3 { box }\nbox width:i')).toThrow(DslError); });
  it('inner let scoped to iteration', () => { expect(interpretSource('for i in 0..3 { let x=i\n box width:x }').length).toBe(3); });
});

describe('v2 for: scene-spawning', () => {
  it('spawns nodes per iteration', () => { expect(countMeshes(interpretSource('for i in 0..8 { box }'))).toBe(8); });
  it('loop var usable in expressions + transforms', () => {
    const r = interpretSource('for i in 0..4 { box\n at i*2,0,0 }');
    const xs = r.map((n) => n.matrix.elements[12]!).sort((a, b) => a - b);
    expect(xs).toEqual([0, 2, 4, 6]);
  });
  it('nested loops', () => { expect(countMeshes(interpretSource('for i in 0..3 { for j in 0..3 { box } }'))).toBe(9); });
  it('works with `if` inside', () => { expect(countMeshes(interpretSource('for i in 0..6 { if i % 2 == 0 { box } else { sphere } }'))).toBe(6); });
  it('works inside `group` + `struct`', () => {
    expect(countMeshes(interpretSource('group g { for i in 0..3 { box } }'))).toBe(3);
    expect(countMeshes(interpretSource('struct S(){ for i in 0..3 { box } }\nS()'))).toBe(3);
  });
  // Q4: after scene-spawning `for`, current = all nodes created across iterations ([] if 0)
  it('Q4: current = all nodes created across iterations', () => {
    const r = interpretSource('for i in 0..4 { box }\nat 9,0,0');
    expect(r.length).toBe(4);
    expect(r.every((n) => Math.abs(n.matrix.elements[12]! - 9) < 1e-9)).toBe(true);
  });
  it('Q4: current = [] if 0 nodes created', () => {
    expect(interpretSource('for i in 0..3 { }').length).toBe(0);
  });
});

describe('v2 for: MAX_LOOP_ITERS=256', () => {
  it('constant is 256', () => { expect(MAX_LOOP_ITERS).toBe(256); });
  it('exactly 256 iterations ok; 257 throws before allocation', () => {
    expect(countMeshes(interpretSource('for i in 0..256 { box }'))).toBe(256);
    expect(() => interpretSource('for i in 0..257 { box }')).toThrow(DslError);
  });
  it('huge empty range still capped', () => { expect(() => interpretSource('for i in 0..1000000000 { }')).toThrow(/MAX_LOOP_ITERS/); });
  it('huge sculpting range capped before touching mesh', () => {
    expect(() => interpretSource('sphere radius:1 widthSegments:8 heightSegments:8\nfor i in 0..100000 { smooth iterations:1 }')).toThrow(/MAX_LOOP_ITERS/);
  });
});

describe('v2 ALGORITHMIC SCULPTING LOOPS', () => {
  it('classifier: only let/if/for + sculpt/displace/deform/smooth', () => {
    expect(isSculptingLoop(parse('smooth iterations:1').slice(0))).toBe(true);
    expect(isSculptingLoop([{ kind: 'let', name: 'x', expr: { kind: 'num', value: 1 }, line: 1 }])).toBe(true);
    expect(isSculptingLoop(parse('sculpt mode:push at:0,0,0 radius:1 strength:1').slice(0))).toBe(true);
    expect(isSculptingLoop(parse('displace strength:0.1').slice(0))).toBe(true);
    expect(isSculptingLoop(parse('deform type:twist amount:1').slice(0))).toBe(true);
    expect(isSculptingLoop(parse('box').slice(0))).toBe(false);            // node creation
    expect(isSculptingLoop(parse('subdivide level:1').slice(0))).toBe(false); // Q6: subdivide disallowed
    expect(isSculptingLoop(parse('at 1 0 0').slice(0))).toBe(false);       // transforms
    expect(isSculptingLoop(parse('material default').slice(0))).toBe(false);
  });

  it('mesh stays active across iterations; restored after', () => {
    const base = interpretSource('sphere radius:1 widthSegments:16 heightSegments:8').length;
    expect(base).toBe(1);
    const r = interpretSource('sphere radius:1 widthSegments:16 heightSegments:8\nfor i in 0..4 { smooth iterations:1 }\nsculpt mode:pull at:1,0,0 radius:0.5 strength:0.1');
    expect(r.length).toBe(1);                 // no nodes spawned
    expect(r[0]!.kind).toBe('mesh');          // restored active mesh
  });

  it('algorithmic sculpting loop produces procedural displacement + records sculpts', () => {
    const src = `
sphere radius:1 widthSegments:32 heightSegments:16
for a in 0..360 step 30 {
  let f = abs(sin(a))
  sculpt mode:pull at:cos(a),0,sin(a) radius:0.4 strength:0.05*f
}`;
    const before = firstMesh(interpretSource('sphere radius:1 widthSegments:32 heightSegments:16')).clone();
    const out = interpret(src);
    expect(out.sculpts.length).toBe(12); // 0..360 step 30 exclusive = 12
    expect(out.stats.nodes).toBe(1);
    const after = firstMesh(out.nodes);
    // geometry actually changed
    expect(triCount(out.nodes)).toBeGreaterThan(0);
    expect(before.getAttribute('position').array).not.toEqual(after.getAttribute('position').array);
  });

  it('`if` + `let` inside sculpting loop allowed', () => {
    expect(() => interpretSource('sphere radius:1 widthSegments:16 heightSegments:8\nfor i in 0..8 { let k=i%2\n if k==0 { smooth iterations:1 } else { smooth iterations:1 } }')).not.toThrow();
  });

  it('subdivide inside sculpting loop disqualifies (Q6)', () => {
    // `subdivide` is not in the sculpting-loop set -> scene-spawning mode; vertex mod then applies... but current mesh + no output; still fine but NOT pinned
    // assert classifier false:
    expect(isSculptingLoop(parse('subdivide level:1').slice(0))).toBe(false);
  });

  it('not a sculpting loop if a node-creating stmt is inside', () => {
    expect(isSculptingLoop(parse('smooth iterations:1\nbox').slice(0))).toBe(false);
  });

  it('sculpting loop inside struct works', () => {
    expect(() => interpretSource('struct S(){ sphere radius:1 widthSegments:16 heightSegments:8\n for i in 0..4 { smooth iterations:1 } }\nS()')).not.toThrow();
  });
});
