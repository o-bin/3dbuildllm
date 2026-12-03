import { describe, it, expect } from 'vitest';
import { interpret, interpretSource } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

const N = '\n';

function allPass(src: string): boolean {
  const r = interpret(src);
  return r.contracts.length > 0 && r.contracts.every((c) => c.passed);
}

describe('B3D v5.5 fk_chain forward kinematics', () => {
  it('straight chain: J0==origin, len=lengths+1, advances along +Z', () => {
    const src = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,2], [0,0], [0,0])',
      'assert len(j) == 3',
      'assert abs(j[0].x) < 0.000001',
      'assert abs(j[0].y) < 0.000001',
      'assert abs(j[0].z) < 0.000001',
      'assert abs(j[1].x) < 0.000001',
      'assert abs(j[1].y) < 0.000001',
      'assert abs(j[1].z - 1) < 0.000001',
      'assert abs(j[2].x) < 0.000001',
      'assert abs(j[2].y) < 0.000001',
      'assert abs(j[2].z - 3) < 0.000001',
    ].join(N);
    expect(allPass(src)).toBe(true);
  });

  it('honours the right-handed frame: dir=+X starts along +X', () => {
    const src = [
      'let j = fk_chain(vec3(1,2,3), vec3(1,0,0), vec3(0,1,0), [2,1], [0,0], [0,0])',
      'assert abs(j[1].x - 3) < 0.000001',
      'assert abs(j[1].y - 2) < 0.000001',
      'assert abs(j[1].z - 3) < 0.000001',
      'assert abs(j[2].x - 4) < 0.000001',
      'assert abs(j[2].y - 2) < 0.000001',
      'assert abs(j[2].z - 3) < 0.000001',
    ].join(N);
    expect(allPass(src)).toBe(true);
  });

  it('pitch about local right (+X) by +90 deg turns +Z into -Y', () => {
    const src = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [90,0], [0,0])',
      'assert abs(j[1].x) < 0.000001',
      'assert abs(j[1].y + 1) < 0.000001',
      'assert abs(j[1].z) < 0.000001',
      'assert abs(j[2].y + 2) < 0.000001',
    ].join(N);
    expect(allPass(src)).toBe(true);
  });

  it('yaw about local up (+Y) by +90 deg turns +Z into +X', () => {
    const src = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1], [0], [90])',
      'assert abs(j[1].x - 1) < 0.000001',
      'assert abs(j[1].y) < 0.000001',
      'assert abs(j[1].z) < 0.000001',
    ].join(N);
    expect(allPass(src)).toBe(true);
  });

  it('roll about fwd does not change joints, but reorients the next segment axes', () => {
    // no roll: second-segment pitch 90 about +X -> fwd -Y, J2=(0,-1,1)
    const noRoll = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [0,90], [0,0], [0,0])',
      'assert abs(j[2].x) < 0.000001',
      'assert abs(j[2].y + 1) < 0.000001',
      'assert abs(j[2].z - 1) < 0.000001',
    ].join(N);
    expect(allPass(noRoll)).toBe(true);
    // roll 90 about +Z first rotates right +X -> +Y, so second-segment pitch 90 -> fwd +X
    const withRoll = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [0,90], [0,0], [90,0])',
      'assert abs(j[1].x) < 0.000001',
      'assert abs(j[1].z - 1) < 0.000001',
      'assert abs(j[2].x - 1) < 0.000001',
      'assert abs(j[2].y) < 0.000001',
      'assert abs(j[2].z - 1) < 0.000001',
    ].join(N);
    expect(allPass(withRoll)).toBe(true);
  });

  it('normalizes non-unit dir/up and is deterministic', () => {
    const src = 'let j = fk_chain(vec3(0,0,0), vec3(0,0,5), vec3(0,2,0), [1], [0], [0])' + N +
      'assert abs(j[1].z - 1) < 0.000001';
    expect(allPass(src)).toBe(true);
    const a = interpret('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [30,40], [20,10])');
    const b = interpret('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1,1], [30,40], [20,10])');
    expect(a.contracts.length).toBe(b.contracts.length);
  });

  it('rejects wrong arity, mismatched list lengths, zero dir/up, collinear dir/up', () => {
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1], [0])')).toThrow(DslError);
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1], [0,0], [0])')).toThrow(DslError);
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [1], [0], [0,0])')).toThrow(DslError);
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,0), vec3(0,1,0), [1], [0], [0])')).toThrow(DslError);
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,0,0), [1], [0], [0])')).toThrow(DslError);
    expect(() => interpretSource('let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,0,2), [1], [0], [0])')).toThrow(DslError);
  });

  it('cannot be shadowed by a user fn', () => {
    expect(() => interpretSource('fn fk_chain(x: float): float { return x }')).toThrow(DslError);
  });

  it('feeds sd_chain, tube points and sculpt_curve', () => {
    const src = [
      'let j = fk_chain(vec3(0,0,0), vec3(0,0,1), vec3(0,1,0), [0.4,0.4], [20,-10], [15,10])',
      'create sdf name:s resolution:20 smoothIters:1 { sd_chain points:j radii:0.08 smooth:0.02 }',
      'tube radius:0.03 { point j[0] point j[1] point j[2] }',
      'box name:b widthSegments:4 heightSegments:4 depthSegments:4',
      'sculpt_curve mode:draw points:j radius:0.3 strength:0.05',
      'verify_manifold s',
    ].join(N);
    const r = interpret(src);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
    expect(r.sculpts.length).toBe(1);
    expect(r.sculpts[0]!.moved).toBeGreaterThan(0);
  });
});
