import { describe, it, expect } from 'vitest';
import { valueNoise3 } from '../src/geometry/modifiers';

describe('seeded 3D noise', () => {
  it('deterministic', () => {
    expect(valueNoise3(1.2, 3.4, 5.6, 7)).toBe(valueNoise3(1.2, 3.4, 5.6, 7));
  });
  it('range [-1,1]', () => {
    for (let i = 0; i < 1000; i++) {
      const v = valueNoise3(i * 0.13, i * 0.07, i * 0.21, 5);
      expect(v).toBeGreaterThanOrEqual(-1.0001); expect(v).toBeLessThanOrEqual(1.0001);
    }
  });
  it('seed changes output', () => { expect(valueNoise3(1, 2, 3, 1)).not.toBe(valueNoise3(1, 2, 3, 2)); });
  it('continuous at integer boundaries', () => {
    const a = valueNoise3(1.999, 0, 0, 1); const b = valueNoise3(2.001, 0, 0, 1);
    expect(Math.abs(a - b)).toBeLessThan(0.1);
  });
});
