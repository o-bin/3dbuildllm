import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { interpret, interpretSource } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { MAX_LIST_LEN, MAX_LOOP_ITERS } from '../src/dsl/expr';
import { MAX_STROKE_STEPS, MAX_TOTAL_TRIS } from '../src/dsl/interpreter';
import { MAX_TRIS_PER_NODE, TAUBIN_LAMBDA, TAUBIN_MU } from '../src/geometry/modifiers';
import {
  MAX_SDF_VOXELS, SDF_DEFAULT_RESOLUTION, SDF_SMOOTH_ITERS,
  sdEllipsoid, sdCapsule, sdCone, sdChain, sdfEval, type SdfNode,
} from '../src/geometry/sdf';
import { DYNTOPO_MIN_L } from '../src/geometry/remesh';

const N = '\n';
const V55_SRC = ['src/geometry/sdf.ts', 'src/geometry/remesh.ts'];

describe('B3D v5.5 safety caps', () => {
  it('constants are exactly the documented caps', () => {
    expect(MAX_SDF_VOXELS).toBe(400_000);
    expect(MAX_STROKE_STEPS).toBe(128);
    expect(MAX_TRIS_PER_NODE).toBe(150_000);
    expect(MAX_TOTAL_TRIS).toBe(300_000);
    expect(DYNTOPO_MIN_L).toBe(1e-4);
    expect(TAUBIN_LAMBDA).toBe(0.5);
    expect(TAUBIN_MU).toBe(-0.53);
    expect(SDF_DEFAULT_RESOLUTION).toBe(48);
    expect(SDF_SMOOTH_ITERS).toBe(3);
    expect(MAX_LIST_LEN).toBe(10_000);
    expect(MAX_LOOP_ITERS).toBe(256);
  });

  it('no eval / new Function / Math.random / any / debug leftovers in v5.5 sources', () => {
    const files = [
      ...V55_SRC,
      'src/dsl/ast.ts', 'src/dsl/expr.ts', 'src/dsl/parser.ts', 'src/dsl/interpreter.ts',
      'src/geometry/modifiers.ts', 'src/llmPrompt.ts',
    ];
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      expect(s, f).not.toMatch(/\beval\s*\(/);
      expect(s, f).not.toMatch(/new\s+Function\s*\(/);
      expect(s, f).not.toMatch(/Math\.random\s*\(/);
      expect(s, f).not.toMatch(/:\s*any\b/);
      expect(s, f).not.toMatch(/\bas\s+any\b/);
      expect(s, f).not.toMatch(/<any>/);
    }
    for (const f of V55_SRC) {
      const s = readFileSync(f, 'utf8');
      expect(s, f).not.toMatch(/DEBUG_[A-Z_]+/);
      expect(s, f).not.toMatch(/console\.(log|error|warn|debug)\s*\(/);
      expect(s, f).not.toMatch(/\bdebugger\b/);
    }
  });

  it('MAX_SDF_VOXELS is enforced before allocation', () => {
    const src = 'create sdf name:s bounds:-10,-10,-10,10,10,10 voxelSize:0.001 { sd_sphere center:0,0,0 radius:1 }';
    expect(() => interpretSource(src)).toThrow(DslError);
    try { interpretSource(src); } catch (e) { expect((e as DslError).message).toMatch(/MAX_SDF_VOXELS/); }
  });

  it('NaN guards: ellipsoid centre, capsule a==b, enveloping cone, chain', () => {
    expect(sdEllipsoid([0, 0, 0], [0, 0, 0], [1, 2, 3])).toBeCloseTo(-1);
    expect(Number.isFinite(sdEllipsoid([0, 0, 0], [0, 0, 0], [0.5, 2, 3]))).toBe(true);
    expect(sdCapsule([0, 0, 0], [0, 0, 0], [0, 0, 0], 0.1, 0.3)).toBeCloseTo(-0.3);
    expect(Number.isFinite(sdCapsule([0.5, 0, 0], [0, 0, 0], [1, 0, 0], 1.5, 0.1))).toBe(true);
    expect(Number.isFinite(sdCone([0.5, 0.5, 0], [0, 0, 0], [0, 1, 0], 0.5, 0.1))).toBe(true);
    expect(Number.isFinite(sdChain([0.5, 0, 0], [[0, 0, 0], [1, 0, 0]], [0.1, 0.1], 0.05))).toBe(true);
  });

  it('SDF evaluation is deterministic and finite', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };
    for (const p of [[0, 0, 0], [1, 0, 0], [0.3, -0.2, 0.5]] as [number, number, number][]) {
      const a = sdfEval(sphere, p); const b = sdfEval(sphere, p);
      expect(a).toBe(b); expect(Number.isFinite(a)).toBe(true);
    }
    const src = 'create sdf name:s resolution:16 { sdf_displace strength:0.03 scale:2 seed:7 { sd_sphere center:0,0,0 radius:1 } }';
    const pa = (interpret(src).nodes[0] as { geometry: { getAttribute: (k: string) => { array: ArrayLike<number> } } }).geometry.getAttribute('position').array;
    const pb = (interpret(src).nodes[0] as { geometry: { getAttribute: (k: string) => { array: ArrayLike<number> } } }).geometry.getAttribute('position').array;
    expect(pa.length).toBe(pb.length);
    for (let i = 0; i < pa.length; i++) expect(pa[i]).toBe(pb[i]);
  });

  it('bounded for loops inside create sdf', () => {
    const src = `create sdf name:s resolution:16 {${N}for i in 0..100000 { sd_sphere center:0,0,0 radius:1 }${N}}`;
    expect(() => interpretSource(src)).toThrow(DslError);
  });

  it('sculpt_curve steps are capped (no unbounded work)', () => {
    const src = `box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}` +
      'sculpt_curve mode:draw points:[vec3(-0.5,0.5,0.5),vec3(0.5,0.5,0.5)] radius:0.3 strength:0.05 steps:1000000';
    const r = interpret(src);
    expect(r.sculpts[0]!.moved).toBeGreaterThan(0);
  });

  it('remesh/dyntopo terminate on a bounded unit box', () => {
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}remesh mode:isotropic targetLength:0.25 iterations:2`)).not.toThrow();
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true detail:0.25${N}dyntopo flood`)).not.toThrow();
  });
});
