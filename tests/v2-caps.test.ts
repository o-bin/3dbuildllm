import { describe, it, expect } from 'vitest';
import { interpretSource, interpret, MAX_LOOP_ITERS, MAX_SCENE_NODES, MAX_TOTAL_TRIS, MAX_TRIS_PER_NODE, MAX_CALL_DEPTH } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

describe('v2 safety caps', () => {
  it('exported constants', () => {
    expect(MAX_LOOP_ITERS).toBe(256);
    expect(MAX_SCENE_NODES).toBe(1000);
    expect(MAX_TOTAL_TRIS).toBe(300_000);
    expect(MAX_TRIS_PER_NODE).toBe(150_000);
    expect(MAX_CALL_DEPTH).toBe(16);
  });

  it('MAX_LOOP_ITERS=256 thrown before allocation', () => {
    expect(interpretSource('for i in 0..256 { box }').length).toBe(256);
    expect(() => interpretSource('for i in 0..257 { box }')).toThrow(DslError);
    expect(() => interpretSource('for i in 0..100000 { box }')).toThrow(/MAX_LOOP_ITERS/);
  });

  it('MAX_SCENE_NODES=1000 total', () => {
    // 256 iters * 4 nodes = 1024 > 1000
    expect(() => interpretSource('for i in 0..255 { box\nbox\nbox\nbox }')).toThrow(/MAX_SCENE_NODES/);
  });

  it('MAX_SCENE_NODES counts clones + struct children', () => {
    expect(() => interpretSource('box\narray count:2000 offset:1,0,0')).toThrow(DslError);
    expect(() => interpretSource('struct S(){ box\nbox }\nfor i in 0..300 { S() }')).toThrow(/MAX_SCENE_NODES|MAX_LOOP_ITERS/);
  });

  it('MAX_TOTAL_TRIS=300000 total', () => {
    expect(() => interpretSource('sphere widthSegments:400 heightSegments:400')).toThrow(/MAX_TOTAL_TRIS/); // est 320k
    expect(() => interpretSource('sphere widthSegments:200 heightSegments:200\narray count:3 offset:3,0,0')).not.toThrow(); // 240k
    expect(() => interpretSource('sphere widthSegments:200 heightSegments:200\narray count:4 offset:3,0,0')).toThrow(/MAX_TOTAL_TRIS/); // 320k
  });

  it('huge segment counts rejected before allocation (no hang)', () => {
    expect(() => interpretSource('sphere widthSegments:100000 heightSegments:100000')).toThrow(DslError);
    expect(() => interpretSource('box widthSegments:100000 heightSegments:100000 depthSegments:100000')).toThrow(DslError);
    expect(() => interpretSource('plane widthSegments:100000 heightSegments:100000')).toThrow(DslError);
  });

  it('subdivide still enforces per-node + total', () => {
    expect(() => interpretSource('sphere widthSegments:200 heightSegments:200\nsubdivide level:1')).toThrow(DslError); // per-node or total
    expect(() => interpretSource('box\nsubdivide level:4')).toThrow(DslError);
  });

  it('array/radial huge count rejected before cloning', () => {
    expect(() => interpretSource('box\narray count:100000 offset:1,0,0')).toThrow(/MAX_SCENE_NODES/);
    expect(() => interpretSource('box\nradial count:100000')).toThrow(/MAX_SCENE_NODES/);
  });

  it('DslError carries kind + 1-based line', () => {
    try { interpretSource('box\nfor i in 0..99999 { }'); throw new Error('no'); }
    catch (e) { expect(e).toBeInstanceOf(DslError); expect((e as DslError).kind).toBe('semantic'); expect((e as DslError).line).toBe(2); }
  });
});

describe('v2 sculpt stats + interpret()', () => {
  it('applySculpt/interpret expose sculpt records; moved==0 warning', () => {
    const out = interpret('sphere radius:1 widthSegments:16 heightSegments:8\nsculpt mode:pull at:99,99,99 radius:0.5 strength:0.1');
    expect(out.sculpts.length).toBe(1);
    expect(out.sculpts[0]!.moved).toBe(0);
    expect(out.warnings.some((w) => w.includes('moved 0 vertices'))).toBe(true);
  });
  it('sculpt moved>0 no warning', () => {
    const out = interpret('sphere radius:1 widthSegments:16 heightSegments:8\nsculpt mode:pull at:1,0,0 radius:0.5 strength:0.1');
    expect(out.sculpts[0]!.moved).toBeGreaterThan(0);
    expect(out.warnings.length).toBe(0);
  });
  it('stats totals', () => {
    const out = interpret('group g { box\nsphere radius:1 widthSegments:8 heightSegments:8 }');
    expect(out.stats.meshes).toBe(2); expect(out.stats.groups).toBe(1); expect(out.stats.nodes).toBe(3); expect(out.stats.tris).toBeGreaterThan(0); expect(out.stats.verts).toBeGreaterThan(0);
  });
  it('interpretSource returns SceneNode[] (v1 contract)', () => { expect(Array.isArray(interpretSource('box'))).toBe(true); });
});
