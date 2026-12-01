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
  try { const stdout = execFileSync(VITE_NODE, [INSPECT, file], { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }); return { code: 0, stdout, stderr: '' }; }
  catch (e) { const err = e as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string }; return { code: err.status ?? 1, stdout: (err.stdout?.toString() ?? ''), stderr: (err.stderr?.toString() ?? '') }; }
}
function tmpB3d(src: string): string { const dir = mkdtempSync(join(tmpdir(), 'b3d-v4-inspect-')); const f = join(dir, 'test.b3d'); writeFileSync(f, src); return f; }

describe('B3D v4 inspect.ts: strict CLI contracts', () => {
  it('reports v4 contracts cleanly; exit 0 when all pass', () => {
    const f = tmpB3d('box name:a\nverify_manifold a\nverify_upright a\nverify_connected scene\nverify_no_duplicates scene');
    const r = runInspect(f);
    expect(r.stdout).toMatch(/contracts: 4 passed, 0 failed/);
    expect(r.code).toBe(0);
  });

  it('exitCode=1 on any v4 contract failure + lists failed kind', () => {
    const f = tmpB3d('plane name:p\nrot 90 0 0\nverify_manifold p\nverify_upright p');
    const r = runInspect(f);
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/contracts: \d+ passed, \d+ failed/);
    expect(r.stdout).toMatch(/FAILED verify_manifold/);
    expect(r.stdout).toMatch(/FAILED verify_upright/);
  });

  it('exitCode=1 on assembly cycle DslError', () => {
    const f = tmpB3d(`box name:a\nanchor t at:0,0,0\nbox name:b\nanchor t at:0,0,0\nlink a.t to b.t\nlink b.t to a.t`);
    const r = runInspect(f); expect(r.code).toBe(1); expect(r.stdout).toMatch(/DslError/);
  });

  it('exitCode=1 on over-constraint DslError', () => {
    const f = tmpB3d(`box name:a\nanchor t at:0,0,0\nbox name:b\nanchor t at:0,0,0\nbox name:c\nanchor t at:0,0,0\nlink a.t to b.t\nlink a.t to c.t`);
    const r = runInspect(f); expect(r.code).toBe(1); expect(r.stdout).toMatch(/over-constraint/i);
  });

  it('link + link_span applied before contracts (phase 3)', () => {
    const f = tmpB3d(`box name:a\nanchor t at:0,0,0\nbox name:b\nanchor t at:0,0,0\nlink a.t to at:5,0,0\nassert a.minX==4.5\nverify_touch a.t at:5,0,0 tol:0.001`);
    const r = runInspect(f); expect(r.code).toBe(0); expect(r.stdout).toMatch(/contracts: 2 passed, 0 failed/);
  });
});
