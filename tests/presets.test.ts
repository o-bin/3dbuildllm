import { describe, it, expect } from 'vitest';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { triangleCount } from '../src/geometry/modifiers';
import { PRESETS } from '../src/presets';
import { LLM_PROMPT } from '../src/llmPrompt';

const MAX_TRIS = 50_000;

function meshes(nodes: SceneNode[], out: SceneNode[] = []): SceneNode[] {
  for (const n of nodes) { if (n.kind === 'mesh') out.push(n); if (n.kind === 'group') meshes(n.children, out); }
  return out;
}
function totalTris(nodes: SceneNode[]): number {
  return meshes(nodes).reduce((a, m) => a + (m.kind === 'mesh' ? triangleCount(m.geometry) : 0), 0);
}

describe('presets', () => {
  it('has 3 rich starter models', () => { expect(PRESETS.length).toBe(3); });
  it('every preset interprets to geometry without error', () => {
    for (const p of PRESETS) expect(() => interpretSource(p.code)).not.toThrow();
  });
  it('names match spec', () => {
    expect(PRESETS[0]!.name.toLowerCase()).toContain('pointed tubular lightbulb');
    expect(PRESETS[1]!.name.toLowerCase()).toContain('fluted classical column & pinned arch');
    expect(PRESETS[2]!.name.toLowerCase()).toContain('organic intertwined pipes');
  });

  // ---- B3D v5 showcase requirements ----
  it('every preset parses cleanly + all contracts pass', () => {
    for (const p of PRESETS) { const r = interpret(p.code); expect(r.contracts.every((c) => c.passed), `${p.name}: ${r.contracts.filter((c) => !c.passed).map((c) => c.message).join('; ')}`).toBe(true); }
  });
  it('every preset stays < 50,000 tris', () => {
    for (const p of PRESETS) expect(totalTris(interpretSource(p.code)), p.name).toBeLessThan(MAX_TRIS);
  });
  it('closed create surface solids pass verify_manifold', () => {
    for (const p of PRESETS) { const r = interpret(p.code); const m = r.contracts.filter((c) => c.kind === 'verify_manifold'); expect(m.length, p.name).toBeGreaterThan(0); expect(m.every((c) => c.passed), p.name).toBe(true); }
  });
  it('every preset inspects fast (< 1s interpret)', () => {
    for (const p of PRESETS) { const t0 = Date.now(); interpretSource(p.code); expect(Date.now() - t0, p.name).toBeLessThan(1000); }
  });
  it('v5 features present in presets', () => {
    const all = PRESETS.map((p) => p.code).join('\n');
    expect(all).toContain('create surface');
    expect(all).toContain('vec3');
    expect(all).toContain('bezier3');
    expect(all).toContain('verify_manifold');
    // preset1 helical thread fix
    expect(PRESETS[0]!.code).toContain('sin(360 * u - 360 * nTurns * v)');
    // preset2 pinning fix: structure between elevated piers; ground on ground(...)
    expect(PRESETS[1]!.code).toContain('pin:structure');
    expect(PRESETS[1]!.code).toContain('pin:ground');
    expect(PRESETS[1]!.code).toContain('ground(');
    expect(PRESETS[1]!.code).not.toContain('pin:ground from pierA');
    // preset3 loft + list + link + arch
    expect(PRESETS[2]!.code).toContain('create loft');
    expect(PRESETS[2]!.code).toContain('pin:ground');
  });
});

describe('LLM prompt', () => {
  it('documents B3D syntax essentials', () => {
    for (const kw of ['mat', 'material', 'group', 'box', 'sphere', 'cylinder', 'cone', 'torus', 'plane', 'lathe', 'extrude', 'profile', 'at', 'rot', 'scale', 'mirror', 'array', 'radial', 'subdivide', 'sculpt', 'displace', 'deform', 'smooth', 'let', '#']) {
      expect(LLM_PROMPT).toContain(kw);
    }
  });
  it('documents B3D v5', () => {
    for (const kw of ['int', 'float', 'vec3', 'list', 'push', 'create mesh', 'create surface', 'create loft', 'arch_span', 'ground', 'MAX_LIST_LEN', 'dot', 'cross', 'normalize', 'pin:ground', 'pin:structure']) {
      expect(LLM_PROMPT, kw).toContain(kw);
    }
  });
});
