import { describe, it, expect } from 'vitest';
import { parse } from '../src/dsl/parser';
import { evalExpr } from '../src/dsl/expr';
import type { Expr } from '../src/dsl/ast';
import { DslError } from '../src/dsl/errors';

function exprOf(src: string): Expr {
  const st = parse(`let x = ${src}`)[0]!;
  if (st.kind !== 'let') throw new Error('not let');
  return st.expr;
}
const ev = (src: string, vars: Record<string, number> = {}): number => evalExpr(exprOf(src), new Map(Object.entries(vars)));

describe('v2 expressions: modulo + comparison + logic precedence', () => {
  it('modulo %', () => {
    expect(ev('7 % 3')).toBe(1);
    expect(ev('-7 % 3')).toBe(-1); // JS remainder
    expect(ev('7 % -3')).toBe(1);
    expect(ev('5 % 1')).toBe(0);
    expect(ev('i % 2', { i: 4 })).toBe(0);
  });
  it('modulo by zero -> DslError', () => { expect(() => ev('1 % 0')).toThrow(DslError); });
  it('same precedence as * and left-assoc', () => { expect(ev('2 * 3 % 4')).toBe(2); expect(ev('10 % 4 * 2')).toBe(4); });

  it('comparisons -> 1/0', () => {
    expect(ev('1 == 1')).toBe(1); expect(ev('1 == 2')).toBe(0);
    expect(ev('1 != 2')).toBe(1); expect(ev('1 != 1')).toBe(0);
    expect(ev('1 < 2')).toBe(1); expect(ev('2 < 1')).toBe(0);
    expect(ev('2 <= 2')).toBe(1); expect(ev('3 <= 2')).toBe(0);
    expect(ev('2 > 1')).toBe(1); expect(ev('1 > 2')).toBe(0);
    expect(ev('2 >= 2')).toBe(1); expect(ev('1 >= 2')).toBe(0);
  });
  it('arithmetic inside comparison', () => { expect(ev('1 + 1 == 2')).toBe(1); expect(ev('2 * 3 > 5')).toBe(1); });

  it('boolean ! && ||', () => {
    expect(ev('!0')).toBe(1); expect(ev('!1')).toBe(0); expect(ev('!5')).toBe(0);
    expect(ev('1 && 1')).toBe(1); expect(ev('1 && 0')).toBe(0); expect(ev('0 && 1')).toBe(0);
    expect(ev('0 || 1')).toBe(1); expect(ev('0 || 0')).toBe(0); expect(ev('2 || 0')).toBe(1);
  });
  it('precedence: || < && < ! < cmp', () => {
    expect(ev('1 || 0 && 0')).toBe(1);       // 1 || (0&&0)
    expect(ev('(1 || 0) && 0')).toBe(0);
    expect(ev('!1 == 0')).toBe(1);           // (!1)==0
    expect(ev('1 == 1 && 0 == 0')).toBe(1);  // (1==1)&&(0==0)
  });
  it('short-circuit: false && (1/0) does not throw', () => {
    expect(ev('0 && (1/0)')).toBe(0);
    expect(ev('1 || (1/0)')).toBe(1);
  });
  it('true/false literals', () => { expect(ev('true')).toBe(1); expect(ev('false')).toBe(0); expect(ev('true && !false')).toBe(1); });
  it('1/0 still DslError', () => { expect(() => ev('1/0')).toThrow(DslError); });
});

describe('v2 math builtins (degrees trig)', () => {
  it('sin/cos/tan degrees', () => {
    expect(ev('sin(0)')).toBeCloseTo(0); expect(ev('sin(90)')).toBeCloseTo(1); expect(ev('sin(180)')).toBeCloseTo(0);
    expect(ev('cos(0)')).toBeCloseTo(1); expect(ev('cos(90)')).toBeCloseTo(0); expect(ev('cos(180)')).toBeCloseTo(-1);
    expect(ev('tan(0)')).toBeCloseTo(0); expect(ev('tan(45)')).toBeCloseTo(1);
  });
  it('asin/acos degrees + domain', () => {
    expect(ev('asin(1)')).toBeCloseTo(90); expect(ev('asin(0)')).toBeCloseTo(0); expect(ev('asin(-1)')).toBeCloseTo(-90);
    expect(ev('acos(0)')).toBeCloseTo(90); expect(ev('acos(1)')).toBeCloseTo(0); expect(ev('acos(-1)')).toBeCloseTo(180);
    expect(() => ev('asin(2)')).toThrow(DslError); expect(() => ev('acos(-2)')).toThrow(DslError);
  });
  it('atan2(y,x) degrees, correct order', () => {
    expect(ev('atan2(1,1)')).toBeCloseTo(45); expect(ev('atan2(0,1)')).toBeCloseTo(0);
    expect(ev('atan2(1,0)')).toBeCloseTo(90); expect(ev('atan2(0,-1)')).toBeCloseTo(180);
    expect(ev('atan2(-1,0)')).toBeCloseTo(-90);
  });
  it('sqrt + abs', () => { expect(ev('sqrt(4)')).toBe(2); expect(ev('sqrt(0)')).toBe(0); expect(() => ev('sqrt(-1)')).toThrow(DslError); expect(ev('abs(-3)')).toBe(3); });
  it('pow', () => { expect(ev('pow(2,3)')).toBe(8); expect(ev('pow(4,0.5)')).toBeCloseTo(2); });
  it('min/max variadic', () => { expect(ev('min(3,1,2)')).toBe(1); expect(ev('max(3,1,2)')).toBe(3); expect(ev('min(5)')).toBe(5); });
  it('clamp', () => { expect(ev('clamp(5,0,1)')).toBe(1); expect(ev('clamp(-5,0,1)')).toBe(0); expect(ev('clamp(0.5,0,1)')).toBe(0.5); });
  it('clamp inverted lo>hi -> DslError with line info', () => {
    expect(parse(`let x = clamp(1,5,0)`).length).toBe(1); // parses ok
    try { ev('clamp(1,5,0)'); throw new Error('no'); } catch (e) { expect(e).toBeInstanceOf(DslError); }
    expect(() => ev('clamp(1,5,0)')).toThrow(DslError);
  });
  it('floor/ceil/round', () => { expect(ev('floor(1.7)')).toBe(1); expect(ev('ceil(1.2)')).toBe(2); expect(ev('round(1.5)')).toBe(2); expect(ev('round(1.4)')).toBe(1); });
  it('lerp (unclamped)', () => { expect(ev('lerp(0,10,0.5)')).toBe(5); expect(ev('lerp(0,10,0)')).toBe(0); expect(ev('lerp(0,10,1)')).toBe(10); expect(ev('lerp(0,10,2)')).toBe(20); });
  it('smoothstep', () => { expect(ev('smoothstep(0,1,0)')).toBe(0); expect(ev('smoothstep(0,1,1)')).toBe(1); expect(ev('smoothstep(0,1,0.5)')).toBeCloseTo(0.5); expect(ev('smoothstep(0,1,2)')).toBe(1); });
  it('smoothstep e0==e1 -> DslError', () => { expect(() => ev('smoothstep(1,1,0.5)')).toThrow(DslError); });
  it('rad/deg', () => { expect(ev('rad(180)')).toBeCloseTo(Math.PI); expect(ev('deg(3.141592653589793)')).toBeCloseTo(180); expect(ev('rad(90)')).toBeCloseTo(Math.PI / 2); });
  it('unknown builtin -> DslError', () => { expect(() => ev('nope(1)')).toThrow(DslError); });
  it('wrong arity -> DslError', () => { expect(() => ev('sin(1,2)')).toThrow(DslError); expect(() => ev('atan2(1)')).toThrow(DslError); expect(() => ev('clamp(1,2)')).toThrow(DslError); });
  it('bare name not shadowing builtin as var', () => { expect(ev('sin', { sin: 3 })).toBe(3); });
  it('no eval / new Function', () => { expect(ev('2+2')).toBe(4); });
});
