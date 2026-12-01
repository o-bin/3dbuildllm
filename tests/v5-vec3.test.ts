import { describe, it, expect } from 'vitest';
import { interpretSource } from '../src/dsl/interpreter';
import { evalValue, type DslValue } from '../src/dsl/expr';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';

const ev = (src: string, vars: Record<string, DslValue | number> = {}): DslValue => {
  const st = parse(`let x = ${src}`)[0]!; if (st.kind !== 'let') throw new Error('not let'); return evalValue(st.expr, new Map(Object.entries(vars)));
};
const v = (src: string): readonly [number, number, number] => { const x = ev(src); if (x.kind !== 'vec3') throw new Error('not vec3'); return x.value; };
const n = (src: string): number => { const x = ev(src); if (x.kind !== 'int' && x.kind !== 'float') throw new Error('not number'); return x.value; };

describe('B3D v5 vec3 constructor + member', () => {
  it('vec3(x,y,z) + vec3(s) uniform', () => { expect(v('vec3(1,2,3)')).toEqual([1, 2, 3]); expect(v('vec3(2)')).toEqual([2, 2, 2]); });
  it('member .x/.y/.z', () => { expect(n('vec3(1,2,3).x')).toBe(1); const st = parse('let x = p.y')[0]!; if (st.kind !== 'let') throw new Error('nope'); expect(evalValue(st.expr, new Map([['p', { kind: 'vec3', value: [1, 2, 3] } as DslValue]]))).toEqual({ kind: 'int', value: 2 }); });
  it('(a+b).x', () => { expect(n('(vec3(1,2,3) + vec3(4,5,6)).x')).toBe(5); expect(n('(vec3(1,2,3) + vec3(4,5,6)).z')).toBe(9); });
  it('chained arr[i].y', () => {
    expect(n('[vec3(1,2,3), vec3(4,5,6)][1].y')).toBe(5);
    expect(n('[vec3(1,2,3), vec3(4,5,6)][0].x')).toBe(1);
  });
  it('member works on any vec3 expr', () => { expect(n('(vec3(1,2,3) * 2).x')).toBe(2); expect(n('normalize(vec3(1,0,0)).x')).toBe(1); });
});

describe('B3D v5 vec3 operators', () => {
  it('+ - both vec3', () => { expect(v('vec3(1,2,3)+vec3(1,1,1)')).toEqual([2, 3, 4]); expect(v('vec3(1,2,3)-vec3(1,1,1)')).toEqual([0, 1, 2]); });
  it('-vec3 componentwise', () => { expect(v('-vec3(1,2,3)')).toEqual([-1, -2, -3]); });
  it('* scalar both sides', () => { expect(v('vec3(1,2,3)*2')).toEqual([2, 4, 6]); expect(v('2*vec3(1,2,3)')).toEqual([2, 4, 6]); });
  it('/ scalar', () => { expect(v('vec3(2,4,6)/2')).toEqual([1, 2, 3]); });
  it('reject vec3 + scalar / - scalar', () => { expect(() => ev('vec3(1,2,3)+1')).toThrow(DslError); expect(() => ev('vec3(1,2,3)-1')).toThrow(DslError); expect(() => ev('1+vec3(1,2,3)')).toThrow(DslError); });
  it('reject vec3 * vec3', () => { expect(() => ev('vec3(1,2,3)*vec3(1,2,3)')).toThrow(DslError); });
  it('reject vec3 / vec3', () => { expect(() => ev('vec3(1,2,3)/vec3(1,2,3)')).toThrow(DslError); });
  it('vec3 / 0 -> DslError', () => { expect(() => ev('vec3(1,2,3)/0')).toThrow(DslError); });
  it('vec3 == / != componentwise', () => { expect(n('vec3(1,2,3)==vec3(1,2,3)')).toBe(1); expect(n('vec3(1,2,3)==vec3(1,2,4)')).toBe(0); expect(n('vec3(1,2,3)!=vec3(1,2,4)')).toBe(1); });
  it('reject ordering on vec3', () => { expect(() => ev('vec3(1,2,3)<vec3(4,5,6)')).toThrow(DslError); });
  it('reject % on vec3', () => { expect(() => ev('vec3(1,2,3)%2')).toThrow(DslError); });
});

describe('B3D v5 vec3 builtins', () => {
  it('dot -> float', () => { expect(n('dot(vec3(1,2,3),vec3(4,5,6))')).toBe(32); });
  it('cross -> vec3', () => { expect(v('cross(vec3(1,0,0),vec3(0,1,0))')).toEqual([0, 0, 1]); });
  it('length -> float', () => { expect(n('length(vec3(3,4,0))')).toBe(5); });
  it('distance -> float', () => { expect(n('distance(vec3(0,0,0),vec3(3,4,0))')).toBe(5); });
  it('normalize -> vec3', () => { expect(v('normalize(vec3(0,5,0))')).toEqual([0, 1, 0]); });
  it('normalize zero-length -> DslError', () => { expect(() => ev('normalize(vec3(0,0,0))')).toThrow(DslError); });
  it('dot/cross reject scalar', () => { expect(() => ev('dot(1,2)')).toThrow(DslError); expect(() => ev('cross(1,2)')).toThrow(DslError); });
});

describe('B3D v5 scalar+vec3 curve overloads', () => {
  it('lerp scalar + vec3', () => { expect(n('lerp(0,10,0.5)')).toBe(5); expect(v('lerp(vec3(0,0,0),vec3(2,4,6),0.5)')).toEqual([1, 2, 3]); });
  it('bezier2 scalar + vec3', () => { expect(v('bezier2(vec3(0,0,0),vec3(1,1,1),vec3(2,0,0),0.5)')).toEqual([1, 0.5, 0.5]); });
  it('bezier3 scalar + vec3', () => { expect(v('bezier3(vec3(0,0,0),vec3(0,1,0),vec3(0,1,0),vec3(0,0,0),0.5)').length).toBe(3); });
  it('hermite scalar + vec3', () => { expect(n('hermite(0,0,1,0,0.5)')).toBe(0.5); expect(v('hermite(vec3(0,0,0),vec3(0,0,0),vec3(1,1,1),vec3(0,0,0),0.5)').length).toBe(3); });
  it('catmull scalar + vec3', () => { expect(n('catmull(0,0,1,1,0.5)')).toBe(0.5); expect(v('catmull(vec3(0,0,0),vec3(0,0,0),vec3(1,1,1),vec3(1,1,1),0.5)').length).toBe(3); });
});

describe('B3D v5 single vec3 anywhere 3D coords accepted', () => {
  const N = '\n';
  it('at vecExpr / at:vecExpr', () => {
    expect(() => interpretSource(`let p = vec3(1,0,0)${N}box${N}at p`)).not.toThrow();
    expect(() => interpretSource(`let p = vec3(1,0,0)${N}box${N}at:p`)).not.toThrow();
    expect(() => interpretSource(`box${N}at vec3(1,2,3)`)).not.toThrow();
    expect(() => interpretSource(`box${N}at (vec3(1,1,1) + vec3(1,1,1))`)).not.toThrow();
  });
  it('existing x,y,z forms unchanged', () => {
    expect(() => interpretSource(`box${N}at 1,2,3`)).not.toThrow();
    expect(() => interpretSource(`box${N}at 1 2 3`)).not.toThrow();
    expect(() => interpretSource(`box${N}at:1,2,3`)).not.toThrow();
  });
  it('point vec3Expr in tube', () => {
    expect(() => interpretSource(`tube radius:0.05 { point vec3(0,0,0) point vec3(1,0,0) point vec3(1,1,0) }`)).not.toThrow();
    expect(() => interpretSource(`let p = vec3(0,1,0)${N}tube radius:0.05 { point vec3(0,0,0) point p point vec3(1,1,0) }`)).not.toThrow();
  });
  it('sculpt at:vecExpr', () => { expect(() => interpretSource(`box${N}sculpt mode:pull at:vec3(0,0,0) radius:1 strength:0.1`)).not.toThrow(); });
  it('anchor at/dir/up vec3', () => {
    expect(() => interpretSource(`box name:a${N}anchor t at:vec3(0,1,0) dir:vec3(0,1,0) up:vec3(1,0,0)`)).not.toThrow();
    expect(() => interpretSource(`let p=vec3(0,1,0)${N}box name:a${N}anchor t at:p dir:p up:vec3(1,0,0)`)).not.toThrow();
  });
  it('array offset vec3', () => { expect(() => interpretSource(`box${N}array count:3 offset:vec3(1,0,0)`)).not.toThrow(); });
});
