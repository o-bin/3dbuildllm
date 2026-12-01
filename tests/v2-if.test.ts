import { describe, it, expect } from 'vitest';
import { interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { parse } from '../src/dsl/parser';

function countMeshes(nodes: SceneNode[]): number { let c = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') c++; else n.children.forEach(w); }; nodes.forEach(w); return c; }

describe('v2 if / else', () => {
  it('parses if + else + else-if', () => {
    expect(parse('if 1 { box }')[0]!.kind).toBe('if');
    const e = parse('if 1 { box } else { sphere }')[0]!;
    if (e.kind === 'if') expect(e.else!.length).toBe(1);
    const chain = parse('if 1 { box } else if 2 { sphere } else { cone }')[0]!;
    if (chain.kind === 'if') { expect(chain.else!.length).toBe(1); expect(chain.else![0]!.kind).toBe('if'); }
  });

  it('truthy = nonzero; cond full expr', () => {
    expect(countMeshes(interpretSource('if 1 { box }'))).toBe(1);
    expect(countMeshes(interpretSource('if 0 { box }'))).toBe(0);
    expect(countMeshes(interpretSource('if 5 { box }'))).toBe(1);
    expect(countMeshes(interpretSource('if -1 { box }'))).toBe(1);
    expect(countMeshes(interpretSource('if 1+1==2 { box }'))).toBe(1);
    expect(countMeshes(interpretSource('let x=3\nif x > 2 && x < 5 { box }'))).toBe(1);
    expect(countMeshes(interpretSource('let x=3\nif !(x==3) { box }'))).toBe(0);
    expect(countMeshes(interpretSource('if 7 % 2 == 1 { box }'))).toBe(1);
  });

  it('if/else', () => {
    expect(countMeshes(interpretSource('if 0 { box } else { sphere }'))).toBe(1);
    expect(interpretSource('if 1 { box } else { sphere }')[0]!.kind).toBe('mesh');
  });

  it('else if chains', () => {
    const src = 'let n=2\nif n==1 { box } else if n==2 { sphere } else { cone }';
    expect(interpretSource(src).length).toBe(1);
    expect(countMeshes(interpretSource('let n=9\nif n==1 { box } else if n==2 { sphere } else { cone }'))).toBe(1);
  });

  it('no else -> nothing when false', () => { expect(interpretSource('if 0 { box }').length).toBe(0); });

  it('nested if', () => { expect(countMeshes(interpretSource('if 1 { if 1 { box } else { sphere } }'))).toBe(1); });

  it('`if` inside `for` + `struct`', () => {
    expect(countMeshes(interpretSource('for i in 0..4 { if i % 2 == 0 { box } }'))).toBe(2);
    expect(countMeshes(interpretSource('struct S(n=4){ for i in 0..n { if i%2==0 { box } else { sphere } } }\nS()'))).toBe(4);
  });

  it('mesh modifiers inside if apply to current mesh', () => {
    expect(() => interpretSource('sphere radius:1 widthSegments:8 heightSegments:8\nif 1 { smooth iterations:1 }')).not.toThrow();
  });

  it('node creation inside if appends to output', () => {
    expect(countMeshes(interpretSource('if 1 { box }\nif 1 { sphere }'))).toBe(2);
  });
});
