import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const dir = mkdtempSync(join(tmpdir(), 'b3d-v55-inspect-'));
  const f = join(dir, 'test.b3d');
  writeFileSync(f, src);
  return f;
}

const SAMPLE = [
  'create sdf name:s resolution:20 smoothIters:1 { sd_sphere center:0,0,0 radius:0.6 }',
  'verify_manifold s',
  'let j = fk_chain(vec3(0,0,0), vec3(0,1,0), vec3(0,0,1), [0.3,0.3], [0,20], [0,0])',
  'box name:b widthSegments:4 heightSegments:4 depthSegments:4',
  'sculpt_curve mode:draw points:j radius:0.3 strength:0.05',
].join('\n');

describe('B3D v5.5 inspect.ts: SDF + fk_chain + sculpt_curve', () => {
  it('reports v5.5 scene cleanly; exit 0 when all contracts pass', () => {
    const r = runInspect(tmpB3d(SAMPLE));
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^file: /m);
    expect(r.stdout).toMatch(/^ok$/m);
    expect(r.stdout).toMatch(/nodes: \d+ \(meshes \d+, groups \d+\)/);
    expect(r.stdout).toMatch(/verts: \d+/);
    expect(r.stdout).toMatch(/tris: \d+/);
    expect(r.stdout).toMatch(/named nodes:/);
    expect(r.stdout).toMatch(/contracts: 1 passed, 0 failed/);
    expect(r.stderr).toBe('');
  });

  it('sculpt_curve movement is surfaced in SculptRecord (no moved-0 warning)', () => {
    const r = runInspect(tmpB3d(SAMPLE));
    expect(r.stdout).not.toMatch(/moved 0 vertices/);
  });

  it('exitCode=1 on a v5.5 fk_chain DslError', () => {
    const bad = 'let j = fk_chain(vec3(0,0,0), vec3(0,0,0), vec3(0,1,0), [1], [0], [0])';
    const r = runInspect(tmpB3d(bad));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/DslError/);
    expect(r.stdout).toMatch(/dir has zero length/);
  });

  it('exitCode=1 on unbounded SDF primitive without bounds', () => {
    const r = runInspect(tmpB3d('create sdf name:s { sd_plane point:0,0,0 normal:0,1,0 }'));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/DslError/);
  });

  it('exitCode=1 on failed v5.5 contract', () => {
    // a flat plane is not a closed manifold
    const r = runInspect(tmpB3d('plane name:p\nrot 90 0 0\nverify_manifold p'));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/contracts: \d+ passed, \d+ failed/);
    expect(r.stdout).toMatch(/FAILED verify_manifold/);
  });
});
