import { describe, it, expect } from 'vitest';
import { interpret, interpretSource, anchorWorld, anchorWorldDir, anchorWorldUp, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

function find(nodes: SceneNode[], name: string): SceneNode | undefined {
  for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } }
  return undefined;
}

describe('B3D v4 oriented anchors', () => {
  it('at + optional dir/up, defaults dir:0,1,0 up:0,0,1', () => {
    const n = interpretSource('box name:a\nanchor t at:1,0,0')[0]!;
    expect(n.anchors.get('t')!.toArray()).toEqual([1, 0, 0]);              // backward compat position
    expect(anchorWorldDir(n, 't').toArray()).toEqual([0, 1, 0]);           // default dir
    expect(anchorWorldUp(n, 't').toArray()).toEqual([0, 0, 1]);            // default up
  });

  it('parses dir/up local-space vectors', () => {
    const r = interpret('box name:a\nanchor t at:0,0,0 dir:1,0,0 up:0,0,1');
    const n = find(r.nodes, 'a')!;
    expect(anchorWorldDir(n, 't').toArray()).toEqual([1, 0, 0]);
    expect(anchorWorldUp(n, 't').toArray()).toEqual([0, 0, 1]);
  });

  it('rejects zero-length dir with DslError', () => {
    expect(() => interpretSource('box name:a\nanchor t at:0,0,0 dir:0,0,0')).toThrow(DslError);
  });
  it('rejects zero-length up with DslError', () => {
    expect(() => interpretSource('box name:a\nanchor t at:0,0,0 up:0,0,0')).toThrow(DslError);
  });

  it('0 triangles, no node (backward compat)', () => {
    const plain = interpret('box').stats;
    const withAnchor = interpret('box\nanchor t at:0,1,0 dir:1,0,0 up:0,0,1').stats;
    expect(withAnchor.tris).toBe(plain.tris); expect(withAnchor.nodes).toBe(plain.nodes);
  });

  it('dir/up transform with rot (upper-3x3 normalized)', () => {
    const r = interpret('box name:a\nanchor t at:0,0,0 dir:1,0,0 up:0,0,1\nrot 0,90,0');
    const n = find(r.nodes, 'a')!;
    const d = anchorWorldDir(n, 't');
    // +X rotated 90° about Y -> -Z
    expect(d.x).toBeCloseTo(0); expect(d.y).toBeCloseTo(0); expect(d.z).toBeCloseTo(-1);
  });

  it('dir/up transform with non-uniform scale (normalized)', () => {
    const r = interpret('box name:a\nanchor t at:0,0,0 dir:1,1,0 up:0,1,0\nscale 2,1,1');
    const n = find(r.nodes, 'a')!;
    const d = anchorWorldDir(n, 't');
    expect(d.length()).toBeCloseTo(1);
  });

  it('dir/up transform with mirror', () => {
    const r = interpret('box name:a\nanchor t at:1,0,0 dir:1,0,0 up:0,0,1\nmirror x');
    const clones = r.nodes.filter((n) => n.name === 'a');
    const dirs = clones.map((n) => anchorWorldDir(n, 't').x).sort((a, b) => a - b);
    expect(dirs[0]).toBeCloseTo(-1); expect(dirs[1]).toBeCloseTo(1); // one original +X, one mirrored -X
  });

  it('dir/up transform with struct/group parent matrices', () => {
    const src = `
struct S() { box name:inner
  anchor t at:0,0,0 dir:1,0,0 up:0,1,0 }
S(name:s)
at 10,0,0
rot 0,90,0
scale 2`;
    const r = interpret(src);
    const inner = find(r.nodes, 'inner')!;
    const d = anchorWorldDir(inner, 't');
    // local +X, group rot90Y -> -Z, (scale 2 normalized) -> -Z
    expect(d.z).toBeCloseTo(-1); expect(d.length()).toBeCloseTo(1);
  });

  it('anchor `at` uses full matrix4 (scaled position)', () => {
    const r = interpret('box name:a\nanchor t at:1,0,0\nscale 3');
    expect(anchorWorld(find(r.nodes, 'a')!, 't').x).toBeCloseTo(3);
  });
});
