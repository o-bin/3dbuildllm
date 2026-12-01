import { describe, it, expect } from 'vitest';
import { interpretSource } from '../src/dsl/interpreter';
import { PRESETS } from '../src/presets';
import { LLM_PROMPT } from '../src/llmPrompt';

describe('presets', () => {
  it('has 3 rich starter models', () => { expect(PRESETS.length).toBe(3); });
  it('every preset interprets to geometry without error', () => {
    for (const p of PRESETS) expect(() => interpretSource(p.code)).not.toThrow();
  });
  it('names match spec', () => {
    expect(PRESETS[0]!.name.toLowerCase()).toContain('sculpted organic');
    expect(PRESETS[1]!.name.toLowerCase()).toContain('low-poly sword');
    expect(PRESETS[2]!.name.toLowerCase()).toContain('twisted architectural column');
  });
});

describe('LLM prompt', () => {
  it('documents B3D syntax essentials', () => {
    for (const kw of ['mat', 'material', 'group', 'box', 'sphere', 'cylinder', 'cone', 'torus', 'plane', 'lathe', 'extrude', 'profile', 'at', 'rot', 'scale', 'mirror', 'array', 'radial', 'subdivide', 'sculpt', 'displace', 'deform', 'smooth', 'let', '#']) {
      expect(LLM_PROMPT).toContain(kw);
    }
  });
});
