import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { parse } from '../src/dsl/parser';
import { evalExpr, BUILTINS, BUILTIN_NAMES } from '../src/dsl/expr';
import { interpret, transformDirUpper3, worldMatrix, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { hash, noise1, noise3, valueNoise3, hash3 } from '../src/geometry/noise';
import { noise3 as modNoise3, valueNoise3 as modValueNoise3 } from '../src/geometry/modifiers';

function exprOf(src: string): any { const st = parse('let x = ' + src)[0]!; return (st as any).expr; }
const ev = (src: string, vars: Record<string, number> = {}): number => evalExpr(exprOf(src), new Map(Object.entries(vars)));
const close = (a: number, b: number, eps = 1e-6): void => { expect(Math.abs(a - b)).toBeLessThan(eps); };

describe('B3D v4 parametric curves', () => {
  it('bezier2', () => { close(ev('bezier2(0,1,2,0)'), 0); close(ev('bezier2(0,1,2,1)'), 2); close(ev('bezier2(0,1,0,0.5)'), 0.5); close(ev('bezier2(0,1,2,0.5)'), 1); });
  it('bezier3', () => { close(ev('bezier3(0,1,2,3,0)'), 0); close(ev('bezier3(0,1,2,3,1)'), 3); close(ev('bezier3(0,0,0,1,0.5)'), 0.125); close(ev('bezier3(0,1,2,3,0.5)'), 1.5); });
  it('hermite', () => { close(ev('hermite(0,0,1,0,0)'), 0); close(ev('hermite(0,0,1,0,1)'), 1); close(ev('hermite(0,0,1,0,0.5)'), 0.5); close(ev('hermite(0,1,1,1,0.5)'), 0.5); });
  it('catmull', () => { close(ev('catmull(0,0,1,1,0)'), 0); close(ev('catmull(0,0,1,1,1)'), 1); close(ev('catmull(0,0,1,1,0.5)'), 0.5); close(ev('catmull(0,1,2,3,0.5)'), 1.5); });
});

describe('B3D v4 hyperbolic & exp/log', () => {
  it('sinh/cosh/tanh', () => { close(ev('sinh(0)'), 0); close(ev('cosh(0)'), 1); close(ev('tanh(0)'), 0); close(ev('tanh(1)'), Math.tanh(1)); close(ev('sinh(1)'), Math.sinh(1)); close(ev('cosh(1)'), Math.cosh(1)); });
  it('exp', () => { close(ev('exp(0)'), 1); close(ev('exp(1)'), Math.E); });
  it('ln', () => { close(ev('ln(1)'), 0); close(ev('ln(e)'), 1); expect(() => ev('ln(0)')).toThrow(DslError); expect(() => ev('ln(-1)')).toThrow(DslError); });
  it('log10', () => { close(ev('log10(1)'), 0); close(ev('log10(100)'), 2); expect(() => ev('log10(0)')).toThrow(DslError); expect(() => ev('log10(-1)')).toThrow(DslError); });
  it('sign', () => { close(ev('sign(5)'), 1); close(ev('sign(-5)'), -1); close(ev('sign(0)'), 0); });
  it('fract', () => { close(ev('fract(1.7)'), 0.7); close(ev('fract(1)'), 0); close(ev('fract(-0.3)'), 0.7); close(ev('fract(0.25)'), 0.25); });
});

describe('B3D v4 vector / orientation scalars', () => {
  it('hypot2/hypot3', () => { close(ev('hypot2(3,4)'), 5); close(ev('hypot3(1,2,2)'), 3); });
  it('dist2/dist3', () => { close(ev('dist2(0,0,3,4)'), 5); close(ev('dist3(0,0,0,1,2,2)'), 3); });
  it('dot2/dot3', () => { close(ev('dot2(1,2,3,4)'), 11); close(ev('dot3(1,2,3,4,5,6)'), 32); });
  it('wrapDeg -> [-180,180)', () => { close(ev('wrapDeg(0)'), 0); close(ev('wrapDeg(180)'), -180); close(ev('wrapDeg(190)'), -170); close(ev('wrapDeg(-190)'), 170); close(ev('wrapDeg(360)'), 0); });
  it('mixAngle shortest-path', () => { close(ev('mixAngle(350,10,0.5)'), 0); close(ev('mixAngle(0,90,0.5)'), 45); close(ev('mixAngle(10,350,0.5)'), 0); close(Math.abs(ev('mixAngle(0,180,0.5)')), 90); });

  // ===== fix #1: yawTo/pitchTo axis consistency, Three.js XYZ, +X forward combined identity =====
  it('yawTo(dx,dz) = atan2(-dz, dx) degrees', () => { close(ev('yawTo(1,0)'), 0); close(ev('yawTo(0,1)'), -90); close(ev('yawTo(0,-1)'), 90); close(Math.abs(ev('yawTo(-1,0)')), 180); });
  it('pitchTo(dx,dy,dz) = atan2(dy, hypot(dx,dz)) degrees', () => { close(ev('pitchTo(1,0,0)'), 0); close(ev('pitchTo(0,1,0)'), 90); close(ev('pitchTo(0,-1,0)'), -90); close(ev('pitchTo(0,0,1)'), 0); });
  it('Three.js XYZ order: rot 0,yaw,pitch pitches +X (not +Z); Ry(yaw)*Rz(pitch)', () => {
    // pitch (Z rotation) moves +X toward +Y; `rot 0,0,pitch` maps +X -> (cos p, sin p, 0)
    const p = 30 * Math.PI / 180;
    const v = new THREE.Vector3(1, 0, 0).applyEuler(new THREE.Euler(0, 0, p, 'XYZ'));
    close(v.x, Math.cos(p)); close(v.y, Math.sin(p)); close(v.z, 0);
    // `rot 0,yaw,0` leaves... +X -> (cos yaw,0,-sin yaw); +Z unchanged by Rz!
    const y = 45 * Math.PI / 180;
    const z = new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(0, y, 0, 'XYZ'));
    close(z.z, Math.cos(y)); // pitched-Z can't change +Z; only yaw
    const z2 = new THREE.Vector3(0, 0, 1).applyEuler(new THREE.Euler(0, 0, p, 'XYZ'));
    close(z2.z, 1); // Rz leaves +Z unchanged -> pitch can't pitch +Z; +X forward!
  });
  it('COMBINED identity: rot 0, yawTo(dx,dz), pitchTo(dx,dy,dz) maps local +X onto normalize(dx,dy,dz)', () => {
    const DEG = Math.PI / 180;
    const cases: Array<[number, number, number]> = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3], [-1, 0.5, -2], [3, -4, 5], [0.001, 0, 0], [-2, 1, 4], [1, 1, 1], [5, 0, 0]];
    for (const [dx, dy, dz] of cases) {
      const yaw = ev(`yawTo(${dx},${dz})`); const pitch = ev(`pitchTo(${dx},${dy},${dz})`);
      const euler = new THREE.Euler(0, yaw * DEG, pitch * DEG, 'XYZ');
      const out = new THREE.Vector3(1, 0, 0).applyEuler(euler);
      const len = Math.hypot(dx, dy, dz); const target = new THREE.Vector3(dx / len, dy / len, dz / len);
      expect(out.distanceTo(target)).toBeLessThan(1e-9);
    }
  });
  it('combined identity on a B3D node (rot 0,yawTo,pitchTo maps +X)', () => {
    const r = interpret('box name:a\nrot 0, yawTo(1,3), pitchTo(1,2,3)');
    const a = r.nodes[0]!;
    const dir = transformDirUpper3(worldMatrix(a), new THREE.Vector3(1, 0, 0));
    const len = Math.hypot(1, 2, 3); const target = new THREE.Vector3(1 / len, 2 / len, 3 / len);
    expect(dir.distanceTo(target)).toBeLessThan(1e-4);
    void (a as SceneNode);
  });
});

describe('B3D v4 easing & periodic waves', () => {
  it('easeIn/easeOut/easeInOut', () => {
    close(ev('easeIn(0.5)'), 0.25); close(ev('easeOut(0.5)'), 0.75); close(ev('easeInOut(0.5)'), 0.5);
    close(ev('easeIn(0)'), 0); close(ev('easeIn(1)'), 1); close(ev('easeOut(1)'), 1); close(ev('easeInOut(0)'), 0); close(ev('easeInOut(1)'), 1);
  });
  it('remap', () => { close(ev('remap(0.5,0,1,0,10)'), 5); close(ev('remap(5,0,10,0,1)'), 0.5); expect(() => ev('remap(1,2,2,0,1)')).toThrow(DslError); });
  it('tri', () => { close(ev('tri(0)'), 0); close(ev('tri(0.5)'), 1); close(ev('tri(1)'), 0); close(ev('tri(0.25)'), 0.5); });
  it('pingpong', () => { close(ev('pingpong(0,1)'), 0); close(ev('pingpong(1,1)'), 1); close(ev('pingpong(2,1)'), 0); expect(() => ev('pingpong(1,0)')).toThrow(DslError); expect(() => ev('pingpong(1,-1)')).toThrow(DslError); });
  it('step(edge,x)', () => { close(ev('step(0.5,0.7)'), 1); close(ev('step(0.5,0.3)'), 0); close(ev('step(1,1)'), 1); });
  it('pulse(a,b,x)', () => { close(ev('pulse(1,2,1.5)'), 1); close(ev('pulse(1,2,3)'), 0); close(ev('pulse(1,2,1)'), 1); close(ev('pulse(1,2,2)'), 1); });
});

describe('B3D v4 deterministic hash / noise (reuse integer hash; NO Math.random)', () => {
  it('hash(seed,idx) in [0,1)', () => {
    for (let i = 0; i < 200; i++) { const h = ev(`hash(7,${i})`); expect(h).toBeGreaterThanOrEqual(0); expect(h).toBeLessThan(1); }
  });
  it('noise1 in [-1,1]', () => { for (let i = 0; i < 200; i++) { const v = ev(`noise1(${i * 0.13})`); expect(v).toBeGreaterThanOrEqual(-1.0001); expect(v).toBeLessThanOrEqual(1.0001); } });
  it('noise3 in [-1,1]', () => { for (let i = 0; i < 100; i++) { const v = ev(`noise3(${i * 0.1},${i * 0.07},${i * 0.21})`); expect(v).toBeGreaterThanOrEqual(-1.0001); expect(v).toBeLessThanOrEqual(1.0001); } });
  it('determinism: identical output across calls', () => {
    expect(ev('hash(3,9)')).toBe(ev('hash(3,9)')); expect(ev('noise1(1.234)')).toBe(ev('noise1(1.234)')); expect(ev('noise3(1,2,3)')).toBe(ev('noise3(1,2,3)'));
    expect(hash(3, 9)).toBe(ev('hash(3,9)')); expect(noise1(1.234)).toBe(ev('noise1(1.234)')); expect(noise3(1, 2, 3)).toBe(ev('noise3(1,2,3)'));
  });
  it('no Math.random used', () => {
    const orig = Math.random; Math.random = () => { throw new Error('Math.random called!'); };
    try { ev('hash(1,2)+noise1(3)+noise3(1,2,3)'); expect(true).toBe(true); } finally { Math.random = orig; }
  });
  it('reuses integer hash; src/geometry/noise.ts exports', () => {
    expect(typeof hash3).toBe('function'); expect(typeof valueNoise3).toBe('function');
    expect(modNoise3(1, 2, 3, 0)).toBe(noise3(1, 2, 3)); // modifiers backward-compat re-export
    expect(modValueNoise3(1, 2, 3, 0)).toBe(valueNoise3(1, 2, 3, 0));
  });
});

describe('B3D v4 builtin hygiene', () => {
  it('all new builtins registered in closed allowlist; no eval/Function', () => {
    const names = ['bezier2','bezier3','hermite','catmull','sinh','cosh','tanh','exp','ln','log10','sign','fract',
      'hypot2','hypot3','dist2','dist3','dot2','dot3','yawTo','pitchTo','mixAngle','wrapDeg',
      'easeIn','easeOut','easeInOut','remap','tri','pingpong','step','pulse','hash','noise1','noise3'];
    for (const n of names) { expect(BUILTINS[n], n).toBeDefined(); expect(BUILTIN_NAMES.has(n), n).toBe(true); }
  });
  it('arity checked', () => { expect(() => ev('sinh(1,2)')).toThrow(DslError); expect(() => ev('hypot3(1,2)')).toThrow(DslError); expect(() => ev('hash(1)')).toThrow(DslError); });
  it('unknown fn -> DslError; fn cannot shadow builtin', () => { expect(() => ev('nope(1)')).toThrow(DslError); expect(() => interpret('fn sinh(x)=x')).toThrow(DslError); });
  it('existing builtins still work (backward compat)', () => { close(ev('sin(90)'), 1); close(ev('sqrt(4)'), 2); close(ev('lerp(0,10,0.5)'), 5); close(ev('smoothstep(0,1,0.5)'), 0.5); });
});
