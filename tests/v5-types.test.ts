import { describe, it, expect } from 'vitest';
import { interpretSource } from '../src/dsl/interpreter';
import { evalValue, evalExpr, type DslValue } from '../src/dsl/expr';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';
import { triangleCount } from '../src/geometry/modifiers';
import * as THREE from 'three';

function firstMeshWidth(nodes: ReturnType<typeof interpretSource>): number {
  let g: THREE.BufferGeometry | undefined;
  const walk = (n: { kind: string; children?: unknown[]; geometry?: THREE.BufferGeometry }): void => {
    if (n.kind === 'mesh' && !g) g = n.geometry; else if (n.kind === 'group') (n.children as typeof n[]).forEach(walk);
  };
  (nodes as unknown as Parameters<typeof walk>[0][]).forEach(walk);
  g!.computeBoundingBox(); return g!.boundingBox!.max.x - g!.boundingBox!.min.x;
}

const ev = (src: string, vars: Record<string, DslValue | number> = {}): DslValue => {
  const st = parse(`let x = ${src}`)[0]!; if (st.kind !== 'let') throw new Error('not let'); return evalValue(st.expr, new Map(Object.entries(vars)));
};
const en = (src: string, vars: Record<string, DslValue | number> = {}): number => {
  const st = parse(`let x = ${src}`)[0]!; if (st.kind !== 'let') throw new Error('not let'); return evalExpr(st.expr, new Map(Object.entries(vars)));
};

describe('B3D v5 DslValue discriminated union', () => {
  it('int vs float vs vec3 vs list kinds', () => {
    expect(ev('1').kind).toBe('int'); expect(ev('1.5').kind).toBe('float');
    expect(ev('vec3(1,2,3)').kind).toBe('vec3'); expect(ev('[]').kind).toBe('list'); expect(ev('[1,2,3]').kind).toBe('list');
  });
  it('untyped v1-v4 numeric semantics preserved', () => {
    expect(en('1+1')).toBe(2); expect(en('7 % 3')).toBe(1); expect(en('-7 % 3')).toBe(-1);
    expect(en('1 < 2')).toBe(1); expect(en('0 && (1/0)')).toBe(0); expect(en('1 || (1/0)')).toBe(1); expect(en('!1')).toBe(0);
    expect(en('lerp(0,10,0.5)')).toBe(5); expect(en('sin(90)')).toBeCloseTo(1); expect(en('bezier3(0,1,2,3,1)')).toBe(3);
  });
  it('evalExpr still returns number; evalValue returns DslValue', () => {
    expect(typeof en('1+1')).toBe('number'); expect(ev('1+1').kind).toBe('int');
  });
});

describe('B3D v5 int / float annotations', () => {
  it(': int enforces Number.isInteger at binding', () => {
    expect(() => interpretSource('let n: int = 3.5')).toThrow(DslError);
    expect(() => interpretSource('let n: int = 1.5')).toThrow(/int/i);
    expect(firstMeshWidth(interpretSource('let n: int = 3\nbox width:n'))).toBeCloseTo(3);
    expect(firstMeshWidth(interpretSource('let n: int = 1 + 1\nbox width:n'))).toBeCloseTo(2);
  });
  it(': int with int(...) truncation is allowed', () => { expect(() => interpretSource('let n: int = int(3.5)\nbox width:n')).not.toThrow(); });
  it(': float accepts int + float', () => { expect(() => interpretSource('let f: float = 1\nbox width:f')).not.toThrow(); expect(() => interpretSource('let f: float = 1.5\nbox width:f')).not.toThrow(); });
  it(': vec3 enforces vec3', () => { expect(() => interpretSource('let v: vec3 = vec3(1,2,3)\nbox')).not.toThrow(); expect(() => interpretSource('let v: vec3 = 1\nbox')).toThrow(DslError); expect(() => interpretSource('let v: vec3 = [1,2,3]\nbox')).toThrow(DslError); });
  it(': list enforces list', () => { expect(() => interpretSource('let xs: list = [1,2,3]\nbox')).not.toThrow(); expect(() => interpretSource('let xs: list = 1\nbox')).toThrow(DslError); expect(() => interpretSource('let xs: list = vec3(1,2,3)\nbox')).toThrow(DslError); });
  it('fn param + return type', () => {
    expect(() => interpretSource('fn f(x: int): int { return x + 1 }\nbox width:f(2)')).not.toThrow();
    expect(() => interpretSource('fn f(x: int): int { return x + 0.5 }\nbox width:f(2)')).toThrow(DslError);
    expect(() => interpretSource('fn f(): vec3 { return vec3(1,2,3) }\nlet p: vec3 = f()\nbox')).not.toThrow();
    expect(() => interpretSource('fn f(): vec3 { return 1 }\nlet p = f()\nbox')).toThrow(DslError);
  });
  it('struct param type', () => {
    expect(() => interpretSource('struct S(n: int) { box width:n }\nS(2)')).not.toThrow();
    expect(() => interpretSource('struct S(n: int) { box width:n }\nS(2.5)')).toThrow(DslError);
    expect(() => interpretSource('struct S(v: vec3 = vec3(0,0,0)) { box width:v.x }\nS()')).not.toThrow();
  });
});

describe('B3D v5 int(x) / float(x)', () => {
  it('int truncates finite toward zero', () => { expect(en('int(3.7)')).toBe(3); expect(en('int(-3.7)')).toBe(-3); expect(en('int(3)')).toBe(3); expect(en('int(0.5)')).toBe(0); });
  it('int rejects non-finite', () => { expect(() => en('int(1/0)')).toThrow(DslError); });
  it('float', () => { expect(en('float(3)')).toBe(3); expect(ev('float(3)').kind).toBe('float'); expect(en('float(1.5)')).toBe(1.5); });
  it('no string conversion', () => { expect(() => en('int(vec3(1,2,3))')).toThrow(DslError); expect(() => en('float([1])')).toThrow(DslError); });
});

// silence unused in typecheck-only helpers
void triangleCount;
