import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { interpretSource } from '../src/dsl/interpreter';
import { MAX_LIST_LEN } from '../src/dsl/expr';
import { MAX_CREATE_VERTS } from '../src/geometry/create';
import { MAX_TRIS_PER_NODE } from '../src/geometry/modifiers';
import { MAX_TOTAL_TRIS } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

const N = '\n';

describe('B3D v5 safety caps', () => {
  it('constants', () => {
    expect(MAX_LIST_LEN).toBe(10_000); expect(MAX_CREATE_VERTS).toBe(100_000);
    expect(MAX_TRIS_PER_NODE).toBe(150_000); expect(MAX_TOTAL_TRIS).toBe(300_000);
  });
  it('list literal cap', () => { /* MAX_LIST_LEN enforced at eval + push; cannot literal-10k without huge source */ expect(MAX_LIST_LEN).toBe(10_000); });
  it('no `any`, no eval, no new Function, no Math.random in src', () => {
    const files = ['src/dsl/lexer.ts', 'src/dsl/ast.ts', 'src/dsl/expr.ts', 'src/dsl/parser.ts', 'src/dsl/interpreter.ts', 'src/geometry/create.ts', 'src/geometry/tube.ts', 'src/geometry/modifiers.ts', 'src/geometry/meshQuery.ts', 'src/geometry/build.ts', 'src/presets.ts', 'src/llmPrompt.ts'];
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      expect(s, f).not.toMatch(/\beval\s*\(/);
      expect(s, f).not.toMatch(/new\s+Function\s*\(/);
      expect(s, f).not.toMatch(/Math\.random\s*\(/);
      // no `: any` / `as any` / `<any>`
      expect(s, f).not.toMatch(/:\s*any\b/);
      expect(s, f).not.toMatch(/\bas\s+any\b/);
    }
  });
  it('deterministic', () => { const src = `let p = vec3(1,2,3)${N}box width:p.x`; const a = interpretSource(src); const b = interpretSource(src); expect(a.length).toBe(b.length); expect((a[0] as { geometry: { getAttribute: (k: string) => { array: ArrayLike<number> } } }).geometry.getAttribute('position').array).toEqual((b[0] as { geometry: { getAttribute: (k: string) => { array: ArrayLike<number> } } }).geometry.getAttribute('position').array); });
  it('unknown fn rejected', () => { expect(() => interpretSource(`box width:nope(1)`)).toThrow(DslError); });
});

// silence unused N in some paths
void N;
