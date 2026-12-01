import { describe, it, expect } from 'vitest';
import { parse } from '../src/dsl/parser';
import { evalExpr } from '../src/dsl/expr';
import type { Expr } from '../src/dsl/ast';
import { DslError } from '../src/dsl/errors';

// pull the expr out of `let x = <expr>`
function exprOf(src: string): Expr {
  const st = parse(`let x = ${src}`)[0]!;
  if (st.kind !== 'let') throw new Error('not let');
  return st.expr;
}

const ev = (src: string, vars: Record<string, number> = {}): number => evalExpr(exprOf(src), new Map(Object.entries(vars)));

describe('numeric expressions', () => {
  it('precedence + - * /', () => {
    expect(ev('1 + 2 * 3')).toBe(7);
    expect(ev('(1 + 2) * 3')).toBe(9);
    expect(ev('10 - 4 - 3')).toBe(3);
    expect(ev('8 / 4 / 2')).toBe(1);
    expect(ev('2 + 3 * 4 - 5')).toBe(9);
  });
  it('unary minus/plus', () => { expect(ev('-2 + 3')).toBe(1); expect(ev('-(1+1)')).toBe(-2); expect(ev('+4')).toBe(4); expect(ev('1 - -1')).toBe(2); });
  it('variables + constants', () => {
    expect(ev('a + 1', { a: 4 })).toBe(5);
    expect(ev('a * b', { a: 3, b: 2 })).toBe(6);
    expect(ev('pi')).toBeCloseTo(Math.PI);
    expect(ev('tau')).toBeCloseTo(2 * Math.PI);
    expect(ev('e')).toBeCloseTo(Math.E);
  });
  it('division by zero -> DslError', () => { expect(() => ev('1/0')).toThrow(DslError); });
  it('unknown variable -> DslError', () => { expect(() => ev('nope')).toThrow(DslError); });
  it('no eval/Function is used', () => { expect(ev('2+2')).toBe(4); });
});
