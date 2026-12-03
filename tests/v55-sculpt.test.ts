import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, worldMatrix } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import {
  applySculpt, applySmooth, applyTaubin, TAUBIN_LAMBDA, TAUBIN_MU, triangleCount,
} from '../src/geometry/modifiers';

const N = '\n';

function firstMesh(src: string): THREE.BufferGeometry {
  const r = interpret(src);
  const m = r.nodes.find((n) => n.kind === 'mesh');
  if (!m || m.kind !== 'mesh') throw new Error('no mesh');
  return m.geometry;
}
function maxZ(g: THREE.BufferGeometry): number {
  const p = g.getAttribute('position').array as ArrayLike<number>;
  let m = -Infinity; for (let i = 2; i < p.length; i += 3) if (p[i]! > m) m = p[i]!;
  return m;
}
function minZ(g: THREE.BufferGeometry): number {
  const p = g.getAttribute('position').array as ArrayLike<number>;
  let m = Infinity; for (let i = 2; i < p.length; i += 3) if (p[i]! < m) m = p[i]!;
  return m;
}
function bboxDiag(g: THREE.BufferGeometry): number {
  g.computeBoundingBox();
  const s = new THREE.Vector3(); g.boundingBox!.getSize(s);
  return s.length();
}

describe('B3D v5.5 sculpt brushes', () => {
  it('all new modes execute and move vertices', () => {
    const modes = ['draw', 'inflate', 'clay', 'crease', 'flatten', 'grab', 'snake_hook'];
    for (const mode of modes) {
      const dir = mode === 'grab' || mode === 'snake_hook' ? ' dir:0,1,0' : '';
      const src = `box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}sculpt mode:${mode} at:0.5,0,0 radius:0.6 strength:0.1${dir}`;
      const r = interpret(src);
      expect(r.sculpts.length, mode).toBe(1);
      expect(r.sculpts[0]!.moved, mode).toBeGreaterThan(0);
    }
  });

  it('existing push/pull/smooth/pinch still work', () => {
    for (const mode of ['push', 'pull', 'smooth', 'pinch']) {
      const src = `box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}sculpt mode:${mode} at:0.5,0,0 radius:0.6 strength:0.1`;
      const r = interpret(src);
      expect(r.sculpts[0]!.moved, mode).toBeGreaterThan(0);
    }
  });

  it('clay moves along the weighted average normal (sign follows strength)', () => {
    const up = new THREE.PlaneGeometry(1, 1, 8, 8);
    applySculpt(up, { mode: 'clay', at: new THREE.Vector3(0, 0, 0), radius: 0.6, strength: 0.1, falloff: 'smooth' });
    expect(maxZ(up)).toBeGreaterThan(0.05);
    const down = new THREE.PlaneGeometry(1, 1, 8, 8);
    applySculpt(down, { mode: 'clay', at: new THREE.Vector3(0, 0, 0), radius: 0.6, strength: -0.1, falloff: 'smooth' });
    expect(minZ(down)).toBeLessThan(-0.05);
  });

  it('flatten pulls a raised vertex back toward the weighted local plane', () => {
    const g = new THREE.PlaneGeometry(1, 1, 8, 8);
    const p = g.getAttribute('position').array as Float32Array;
    // raise the centre vertex
    let center = -1; let best = Infinity;
    for (let i = 0; i < p.length; i += 3) {
      const d = p[i]! * p[i]! + p[i + 1]! * p[i + 1]!;
      if (d < best) { best = d; center = i; }
    }
    p[center + 2] = 0.3;
    applySculpt(g, { mode: 'flatten', at: new THREE.Vector3(0, 0, 0), radius: 0.6, strength: 1, falloff: 'smooth' });
    expect(p[center + 2]!).toBeLessThan(0.25);
  });

  it('symmetry:x mirrors the brush across local x=0', () => {
    const sym = firstMesh(`box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}sculpt mode:draw at:0.5,0,0 radius:0.6 strength:0.1 symmetry:x`);
    sym.computeBoundingBox();
    expect(sym.boundingBox!.min.x).toBeLessThan(-0.5);
    expect(sym.boundingBox!.max.x).toBeGreaterThan(0.5);
    const one = firstMesh(`box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}sculpt mode:draw at:0.5,0,0 radius:0.6 strength:0.1`);
    one.computeBoundingBox();
    expect(one.boundingBox!.min.x).toBeCloseTo(-0.5);
  });

  it('grab/snake_hook require dir; invalid mode/radius/falloff rejected', () => {
    expect(() => interpretSource(`box${N}sculpt mode:grab at:0,0,0 radius:0.5 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt mode:snake_hook at:0,0,0 radius:0.5 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt mode:nope at:0,0,0 radius:0.5 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt mode:draw at:0,0,0 radius:0 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt mode:draw at:0,0,0 radius:0.5 strength:0.1 falloff:nope`)).toThrow(DslError);
  });
});

describe('B3D v5.5 sculpt_curve', () => {
  it('Catmull-Rom stroke moves vertices along the curve', () => {
    const src = `box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}` +
      'sculpt_curve mode:draw points:[vec3(-0.5,0.5,0.5),vec3(0.5,0.5,0.5)] radius:0.3 strength:0.1';
    const r = interpret(src);
    expect(r.sculpts.length).toBe(1);
    expect(r.sculpts[0]!.moved).toBeGreaterThan(0);
  });

  it('sculpt_stroke is an alias; symmetry + steps + falloff accepted', () => {
    const src = `box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}` +
      'sculpt_stroke mode:clay points:[vec3(-0.5,0.5,0),vec3(0,0.5,0.5),vec3(0.5,0.5,0)] radius:0.3 strength:0.1 falloff:linear steps:8 symmetry:x';
    const r = interpret(src);
    expect(r.sculpts.length).toBe(1);
    expect(r.sculpts[0]!.moved).toBeGreaterThan(0);
  });

  it('steps are capped at MAX_STROKE_STEPS without hanging', () => {
    const src = `box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}` +
      'sculpt_curve mode:draw points:[vec3(-0.5,0.5,0.5),vec3(0.5,0.5,0.5)] radius:0.3 strength:0.05 steps:100000';
    const r = interpret(src);
    expect(r.sculpts[0]!.moved).toBeGreaterThan(0);
  });

  it('requires >=2 vec3 points and valid radius/mode', () => {
    expect(() => interpretSource(`box${N}sculpt_curve points:[vec3(0,0,0)] radius:0.3 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt_curve points:[vec3(0,0,0),vec3(1,0,0)] radius:0 strength:0.1`)).toThrow(DslError);
    expect(() => interpretSource(`box${N}sculpt_curve mode:nope points:[vec3(0,0,0),vec3(1,0,0)] radius:0.3 strength:0.1`)).toThrow(DslError);
  });
});

describe('B3D v5.5 smooth mode:taubin', () => {
  it('constants + default laplacian unchanged', () => {
    expect(TAUBIN_LAMBDA).toBe(0.5);
    expect(TAUBIN_MU).toBe(-0.53);
    const a = new THREE.SphereGeometry(1, 16, 12);
    const b = new THREE.SphereGeometry(1, 16, 12);
    applySmooth(a, 3);
    applySmooth(b, 3, 'laplacian');
    const pa = a.getAttribute('position').array as ArrayLike<number>;
    const pb = b.getAttribute('position').array as ArrayLike<number>;
    for (let i = 0; i < pa.length; i++) expect(pa[i]!).toBeCloseTo(pb[i]!, 10);
  });

  it('applyTaubin(0) is identity', () => {
    const g = new THREE.SphereGeometry(1, 12, 8);
    const before = Float32Array.from(g.getAttribute('position').array as ArrayLike<number>);
    applyTaubin(g, 0);
    const after = g.getAttribute('position').array as ArrayLike<number>;
    for (let i = 0; i < after.length; i++) expect(after[i]!).toBeCloseTo(before[i]!, 10);
  });

  it('volume-preserving vs laplacian on a sphere; topology unchanged', () => {
    const lap = new THREE.SphereGeometry(1, 20, 14);
    const tau = new THREE.SphereGeometry(1, 20, 14);
    const tris = triangleCount(tau);
    applySmooth(lap, 10, 'laplacian');
    applySmooth(tau, 10, 'taubin');
    expect(triangleCount(tau)).toBe(tris);
    expect(bboxDiag(tau)).toBeGreaterThan(bboxDiag(lap));
    expect(bboxDiag(tau)).toBeGreaterThan(3.0);
  });

  it('DSL smooth mode:taubin/lambda/mu parse and run', () => {
    expect(() => interpretSource(`box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}smooth iterations:3 mode:taubin`)).not.toThrow();
    expect(() => interpretSource(`box name:b widthSegments:4 heightSegments:4 depthSegments:4${N}smooth 2 mode:taubin lambda:0.4 mu:-0.42`)).not.toThrow();
    expect(() => interpretSource(`box${N}smooth iterations:2 mode:nope`)).toThrow(DslError);
  });
});

// keep imports used
void worldMatrix;
