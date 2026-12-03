import { describe, it, expect } from 'vitest';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { PRESETS } from '../src/presets';

const N = '\n';

function meshCount(nodes: SceneNode[]): number {
  let c = 0;
  const w = (n: SceneNode): void => { if (n.kind === 'mesh') c++; else n.children.forEach(w); };
  nodes.forEach(w); return c;
}
function allContractsPass(src: string): boolean {
  const r = interpret(src);
  return r.contracts.length > 0 && r.contracts.every((c) => c.passed);
}

describe('B3D v5.5 backward compatibility: v1 syntax', () => {
  it('all v1 primitives still parse/build', () => {
    const src = [
      'box name:box1 width:2 height:1 depth:1',
      'sphere name:sphere1 radius:1',
      'cylinder name:cyl radius:0.5 height:1',
      'cone name:cone1 radius:0.5 height:1',
      'torus name:torus1 radius:1 tube:0.2',
      'plane name:plane1 width:1 height:1',
      'lathe segments:8 name:lathe1 { point 0 0 point 1 0 point 1 1 point 0 1 }',
      'extrude depth:0.2 name:extrude1 { point 0 0 point 1 0 point 1 1 }',
      'profile name:profile1 { point 0 0 point 1 0 point 1 1 }',
    ].join(N);
    expect(meshCount(interpretSource(src))).toBe(9);
  });

  it('v1 modifiers still work', () => {
    const src = [
      'box name:b widthSegments:2 heightSegments:2 depthSegments:2',
      'at 1,2,3', 'rot 0,45,0', 'scale 2', 'smooth 2', 'subdivide level:1',
      'sculpt mode:push at:0,0,0 radius:1 strength:0.01',
      'sculpt mode:pull at:0,0,0 radius:1 strength:0.01',
      'sculpt mode:smooth at:0,0,0 radius:1 strength:0.1',
      'sculpt mode:pinch at:0,0,0 radius:1 strength:0.01',
      'displace strength:0.01 scale:2 seed:1', 'deform type:twist axis:y amount:15',
    ].join(N);
    expect(() => interpretSource(src)).not.toThrow();
  });
});

describe('B3D v5.5 backward compatibility: v2/v3 syntax', () => {
  it('let/if/else/for/fn/mat/material + mirror/array/radial', () => {
    const src = [
      'mat m color:#ff0000 roughness:0.4',
      'let n: int = 3',
      'fn twice(x: float): float { return x * 2 }',
      'for i in 0..n {',
      '  box name:b width:twice(0.5)',
      '  at i,0,0',
      '}',
      'if n > 1 {',
      '  sphere radius:0.2',
      '  at 0,1,0',
      '} else {',
      '  cone radius:0.2 height:0.4',
      '}',
      'material m',
      'mirror x',
      'array count:2 offset:3,0,0',
      'radial count:3 axis:y',
    ].join(N);
    expect(() => interpretSource(src)).not.toThrow();
  });

  it('v3 tube/lathe/anchor/link + verifiers', () => {
    const src = [
      'tube radius:0.05 name:tub { point 0,0,0 point 1,0,0 point 1,1,0 }',
      'lathe segments:12 name:l { point 0,0 point 0.5,0 point 0.5,1 point 0,1 }',
      'anchor tip at:0,1,0',
      'cylinder radius:0.1 height:0.5 name:c',
      'anchor base at:0,-0.25,0',
      'link c.base to l.tip',
      'verify_manifold l',
    ].join(N);
    const r = interpret(src);
    expect(r.contracts.length).toBe(1);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
    expect(meshCount(r.nodes)).toBeGreaterThanOrEqual(2);
  });

  it('v4 verifiers + assert still pass on a clean scene', () => {
    const src = [
      'box name:a widthSegments:2 heightSegments:2 depthSegments:2',
      'assert 1 == 1',
      'verify_manifold a',
      'verify_upright a',
      'verify_connected scene',
      'verify_no_duplicates scene',
    ].join(N);
    expect(allContractsPass(src)).toBe(true);
  });
});

describe('B3D v5.5 backward compatibility: v5 syntax', () => {
  it('create mesh/surface/loft still build and verify', () => {
    const tet = `create mesh name:t {${N}let a = vert(0,0,0)${N}let b = vert(1,0,0)${N}let c = vert(0,1,0)${N}let d = vert(0,0,1)${N}tri a,b,c${N}tri a,d,c${N}tri a,b,d${N}tri b,c,d${N}}`;
    expect(() => interpretSource(tet + N + 'verify_manifold t')).not.toThrow();
    const surf = 'create surface uSegs:8 vSegs:6 uClosed:true capStart:true capEnd:true name:s { let a = u * 360 return vec3(cos(a) * 0.5, v, sin(a) * 0.5) }';
    expect(() => interpretSource(surf + N + 'verify_manifold s')).not.toThrow();
    const loft = `create loft uClosed:true capStart:true capEnd:true name:l { ring [vec3(0,0,0),vec3(1,0,0),vec3(0,1,0)] ring [vec3(0,1,0),vec3(1,1,0),vec3(0,1,1)] }`;
    expect(() => interpretSource(loft + N + 'verify_manifold l')).not.toThrow();
  });

  it('vec3/list indexing, struct and assert unchanged', () => {
    const src = [
      'assert [vec3(1,2,3), vec3(4,5,6)][0].x == 1',
      'assert [vec3(1,2,3), vec3(4,5,6)][1].z == 6',
      'let xs: list = []',
      'push xs 5',
      'push xs 6',
      'assert len(xs) == 2',
      'struct S(v = 2) { box width:v name:sb }',
      'S()',
    ].join(N);
    expect(allContractsPass(src)).toBe(true);
  });

  it('DslValue/verifier surface is additive only (v5 presets still present)', () => {
    expect(PRESETS.length).toBe(3);
    expect(PRESETS.map((p) => p.name)).toEqual([
      'Pointed Tubular Lightbulb',
      'Fluted Classical Column & Pinned Arch',
      'Organic Intertwined Pipes',
    ]);
  });
});

describe('B3D v5.5 backward compatibility: error contracts', () => {
  it('old errors still throw DslError', () => {
    expect(() => interpretSource('box width:nope(1)')).toThrow(DslError);
    expect(() => interpretSource('if 1 { box')).toThrow(DslError);
    expect(() => interpretSource('create mesh { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,5 }')).toThrow(DslError);
  });
});
