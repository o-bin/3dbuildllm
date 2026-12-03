import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interpret } from '../src/dsl/interpreter';

const ROOT = process.cwd();
const VITE_NODE = join(ROOT, 'node_modules', '.bin', 'vite-node');
const INSPECT = join(ROOT, 'scripts', 'inspect.ts');

interface Run { code: number; stdout: string; stderr: string; }
function runInspect(file: string): Run {
  try {
    const stdout = execFileSync(VITE_NODE, [INSPECT, file], { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return { code: err.status ?? 1, stdout: err.stdout?.toString() ?? '', stderr: err.stderr?.toString() ?? '' };
  }
}
function tmpB3d(src: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'b3d-v56e-'));
  const f = join(dir, 'test.b3d');
  writeFileSync(f, src);
  return f;
}

describe('B3D v5.6e SDF warnings', () => {
  it('warns when an explicit bound clips the field, naming the node and faces', () => {
    const src = 'create sdf name:cutme resolution:12 bounds:-0.5,-0.5,-0.5,0.5,0.5,0.5 { sd_sphere center:0,0,0 radius:1 }';
    const r = interpret(src);
    const clip = r.warnings.find((w) => w.includes('grid boundary'));
    expect(clip).toBeDefined();
    expect(clip).toContain('cutme');
    expect(clip).toMatch(/-X|\+X|-Y|\+Y|-Z|\+Z/);
  });

  it('does not warn for an intentional sd_plane cut with explicit bounds', () => {
    const src = 'create sdf name:slice resolution:12 bounds:-1,0,-1,1,1,1 { sdf_intersect { sd_plane point:0,0,0 normal:0,1,0 sd_sphere center:0,0,0 radius:1 } }';
    const r = interpret(src);
    expect(r.warnings.some((w) => w.includes('grid boundary'))).toBe(false);
  });

  it('warns when the SDF produces multiple disconnected islands', () => {
    const src = 'create sdf name:islands resolution:24 { sd_sphere center:-1,0,0 radius:0.35 sd_sphere center:1,0,0 radius:0.35 }';
    const r = interpret(src);
    const island = r.warnings.find((w) => w.includes('disconnected surface islands'));
    expect(island).toBeDefined();
    expect(island).toContain('islands');
    expect(island).toMatch(/2/);
  });

  it('warns when voxelSize is too coarse for the smallest feature', () => {
    const src = 'create sdf name:tiny voxelSize:0.04 bounds:-0.1,-0.1,-0.1,0.1,0.1,0.1 { sd_sphere center:0,0,0 radius:0.035 }';
    const r = interpret(src);
    const w = r.warnings.find((x) => x.includes('smallest feature radius'));
    expect(w).toBeDefined();
    expect(w).toContain('tiny');
    expect(w).toContain('voxelSize=0.04');
  });

  it('a clean valid SDF scene produces no new SDF warnings', () => {
    const src = 'create sdf name:clean resolution:20 smoothIters:1 { sd_sphere center:0,0,0 radius:1 }';
    const r = interpret(src);
    expect(r.warnings.filter((w) => w.startsWith('create sdf'))).toEqual([]);
  });
});

describe('B3D v5.6e inspect surfaces SDF diagnostics', () => {
  it('prints clipping and island warnings without failing a contract-free scene', () => {
    const src = [
      'create sdf name:clip resolution:12 bounds:-0.5,-0.5,-0.5,0.5,0.5,0.5 { sd_sphere center:0,0,0 radius:1 }',
      'create sdf name:islands resolution:24 { sd_sphere center:-1,0,0 radius:0.35 sd_sphere center:1,0,0 radius:0.35 }',
    ].join('\n');
    const r = runInspect(tmpB3d(src));
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/warnings:/);
    expect(r.stdout).toMatch(/grid boundary/);
    expect(r.stdout).toMatch(/disconnected surface islands/);
    expect(r.stderr).toBe('');
  });
});
