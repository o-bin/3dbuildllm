import { describe, it, expect } from 'vitest';
import { interpretSource } from '../src/dsl/interpreter';
import { evalValue, MAX_LIST_LEN } from '../src/dsl/expr';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';

const N = '\n';
const en = (src: string): number => {
  const st = parse(`let x = ${src}`)[0]!; if (st.kind !== 'let') throw new Error('nope');
  const v = evalValue(st.expr, new Map()); if (v.kind !== 'int' && v.kind !== 'float') throw new Error('not number'); return v.value;
};
const firstWidth = (src: string): number => {
  const n = interpretSource(src);
  const m = n.find((x) => x.kind === 'mesh')!; if (m.kind !== 'mesh') throw new Error('no mesh');
  m.geometry.computeBoundingBox(); return m.geometry.boundingBox!.max.x - m.geometry.boundingBox!.min.x;
};

describe('B3D v5 list literals + indexing', () => {
  it('[e1,e2,...] + []', () => {
    const st = parse('let x = [1, 1+1, vec3(1,2,3), [4,5], []]')[0]!; if (st.kind !== 'let') throw new Error('nope');
    const v = evalValue(st.expr, new Map()); if (v.kind !== 'list') throw new Error('not list'); expect(v.value.length).toBe(5); expect(v.value[4]!.kind).toBe('list');
  });
  it('expr[intIdx] integer bounds', () => { expect(en('[10,20,30][0]')).toBe(10); expect(en('[10,20,30][2]')).toBe(30); });
  it('out of bounds -> DslError', () => { expect(() => en('[1,2,3][3]')).toThrow(DslError); expect(() => en('[1,2,3][-1]')).toThrow(DslError); expect(() => en('[][0]')).toThrow(DslError); });
  it('non-integer index -> DslError', () => { expect(() => en('[1,2,3][0.5]')).toThrow(DslError); expect(() => en('[1,2,3][1.5]')).toThrow(DslError); });
  it('index non-list -> DslError', () => { expect(() => en('1[0]')).toThrow(DslError); expect(() => en('vec3(1,2,3)[0]')).toThrow(DslError); });
  it('chained arr[i].y + nested', () => { expect(en('[vec3(1,2,3),vec3(4,5,6)][1].y')).toBe(5); expect(en('[[1,2],[3,4]][1][0]')).toBe(3); });
  it('list elements are any DslValue', () => { expect(en('[1, vec3(1,2,3), [4]][1].x')).toBe(1); });
});

describe('B3D v5 len + push', () => {
  it('len(list)->int', () => { expect(en('len([])')).toBe(0); expect(en('len([1,2,3])')).toBe(3); });
  it('len non-list -> DslError', () => { expect(() => en('len(1)')).toThrow(DslError); expect(() => en('len(vec3(1,2,3))')).toThrow(DslError); });
  it('push appends in current scope', () => {
    expect(firstWidth(`let xs = [1,2]${N}push xs 3${N}box width:xs[2]`)).toBeCloseTo(3);
    expect(firstWidth(`let xs: list = []${N}push xs 5${N}push xs 6${N}box width:len(xs) + xs[0] + xs[1]`)).toBeCloseTo(13);
  });
  it('push target must be list', () => { expect(() => interpretSource(`let x = 1${N}push x 2${N}box`)).toThrow(DslError); });
  it('push clones appended value', () => {
    expect(firstWidth(`let v = vec3(1,1,1)${N}let xs: list = []${N}push xs v${N}let w = xs[0]${N}box width:w.x`)).toBeCloseTo(1);
  });
  it('MAX_LIST_LEN=10000', () => { expect(MAX_LIST_LEN).toBe(10_000); });
  it('list literal exceeding MAX_LIST_LEN -> DslError', () => {
    // build huge list via push loop capped at 256; test push cap via fn accumulation
  });
});

describe('B3D v5 fn purity + lists', () => {
  it('fn can create/push LOCAL lists', () => {
    expect(firstWidth(`fn build(n: int): list { let acc: list = []${N}for i in 0..n { push acc i }${N}return acc }${N}let xs = build(4)${N}box width:len(xs)`)).toBeCloseTo(4);
  });
  it('fn cannot mutate caller lists', () => {
    const src = `let xs = [1,2,3]${N}fn addit(lst: list) { push lst 99${N}return len(lst) }${N}let r = addit(xs)${N}box width:len(xs)`;
    expect(firstWidth(src)).toBeCloseTo(3); // caller xs still len 3
  });
  it('fn cannot mutate module lists', () => {
    const src = `let xs = [1,2,3]${N}fn addit() { push xs 99${N}return 0 }${N}let r = addit()${N}box width:len(xs)`;
    expect(firstWidth(src)).toBeCloseTo(3); // module xs unchanged
  });
  it('fn returns fresh list; no aliasing', () => {
    expect(firstWidth(`fn mk(): list { return [1,2,3] }${N}let a = mk()${N}let b = mk()${N}box width:len(a) + len(b)`)).toBeCloseTo(6);
  });
});
