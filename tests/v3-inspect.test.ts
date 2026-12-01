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
    return { code: err.status ?? 1, stdout: (err.stdout?.toString() ?? ''), stderr: (err.stderr?.toString() ?? '') };
  }
}

function tmpB3d(src: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'b3d-inspect-'));
  const f = join(dir, 'test.b3d');
  writeFileSync(f, src);
  return f;
}

describe('B3D v3 inspect.ts: strict CLI contracts', () => {
  it('prints `contracts: P passed, F failed`', () => {
    const f = tmpB3d('box name:a\nverify_grounded a tol:10\nassert 1');
    const r = runInspect(f);
    expect(r.stdout).toMatch(/contracts: 2 passed, 0 failed/);
    expect(r.code).toBe(0);
  });

  it('exit code 1 when F > 0', () => {
    const f = tmpB3d('box name:a height:1\nat 0,5,0\nverify_grounded a');
    const r = runInspect(f);
    expect(r.stdout).toMatch(/contracts: 0 passed, 1 failed/);
    expect(r.code).toBe(1);
  });

  it('lists every failed verifier with measured values + line numbers', () => {
    const src = [
      'box name:a height:1', 'at 0,5,0',
      'verify_grounded a',            // L3 fails
      'verify_touch a.top at:99,99,99 tol:0.01', // L4 fails
      'assert 1 == 2',                // L5 fails
      'box name:b size:1 at 0,0,0',   // hmm at on box param... keep separate
    ].join('\n');
    // simpler clean version
    const clean = ['box name:a height:1', 'at 0,5,0', 'verify_grounded a', 'verify_touch a at:99,99,99 tol:0.01', 'assert 1 == 2'].join('\n');
    void src;
    const r = runInspect(tmpB3d(clean));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/contracts: 0 passed, 3 failed/);
    expect(r.stdout).toMatch(/FAILED verify_grounded L3/);
    expect(r.stdout).toMatch(/FAILED verify_touch L4/);
    expect(r.stdout).toMatch(/FAILED assert L5/);
    // measured values
    expect(r.stdout).toMatch(/worldMinY|distance|separation|overlap|value/i);
  });

  it('no contracts -> contracts: 0 passed, 0 failed, exit 0', () => {
    const r = runInspect(tmpB3d('box name:a'));
    expect(r.stdout).toMatch(/contracts: 0 passed, 0 failed/);
    expect(r.code).toBe(0);
  });

  it('non-destructive contracts do not block scene output; DslError still exit 1', () => {
    // contract failure doesn't suppress geometry output
    const r = runInspect(tmpB3d('box name:a\nassert 0'));
    expect(r.stdout).toMatch(/tris:/);
    expect(r.stdout).toMatch(/contracts: 0 passed, 1 failed/);
    expect(r.code).toBe(1);
    // syntax error -> exit 1
    const r2 = runInspect(tmpB3d('box bogus:1'));
    expect(r2.code).toBe(1);
  });

  it('nested + loop contracts all reported', () => {
    const src = 'for i in 0..3 {\nbox name:s size:1\nat i,5,0\nverify_grounded s\n}';
    const r = runInspect(tmpB3d(src));
    expect(r.stdout).toMatch(/contracts: 0 passed, 3 failed/);
    expect(r.code).toBe(1);
  });
});
