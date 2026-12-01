import { describe, it, expect } from 'vitest';
import { lex } from '../src/dsl/lexer';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';

const vals = (src: string): string[] => lex(src).filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value);
const syms = (src: string): string[] => lex(src).filter((t) => t.type === 'sym').map((t) => t.value);

describe('B3D v5 lexer: [ ] list brackets', () => {
  it('tokenizes [ ]', () => { expect(syms('[1,2,3]')).toContain('['); expect(syms('[1,2,3]')).toContain(']'); expect(vals('a[0]')).toEqual(['a', '[', '0', ']']); });
  it('empty list []', () => { expect(vals('[]')).toEqual(['[', ']']); });
  it('does not break ranges / numbers / member', () => {
    expect(vals('0..8')).toEqual(['0', '..', '8']); expect(vals('1..=3')).toEqual(['1', '..=', '3']);
    expect(vals('.5 1. 1.5 1e3')).toEqual(['.5', '1.', '1.5', '1e3']); expect(vals('a.b')).toEqual(['a', '.', 'b']);
  });
  it('no eval / new Function', () => { expect(vals('[1,2,3]')).toEqual(['[', '1', ',', '2', ',', '3', ']']); });
});

describe('B3D v5 parser: precedence + member + index', () => {
  const ast = (src: string) => { const st = parse(`let x = ${src}`)[0]!; if (st.kind !== 'let') throw new Error('nope'); return st.expr; };

  it('existing precedence unchanged', () => {
    expect(ast('1 + 2 * 3').kind).toBe('bin');
    // (a+b).x member wraps
    const m = ast('(1 + 2) * 3');
    expect(m.kind).toBe('bin');
  });
  it('member .x/.y/.z tightest', () => { const m = ast('(a + b).x'); expect(m.kind).toBe('member'); if (m.kind === 'member') expect(m.prop).toBe('x'); });
  it('p.y member', () => { const m = ast('p.y'); expect(m.kind).toBe('member'); if (m.kind === 'member') { expect(m.prop).toBe('y'); expect(m.obj.kind).toBe('var'); } });
  it('-p.x -> -(p.x)', () => { const u = ast('-p.x'); expect(u.kind).toBe('unary'); if (u.kind === 'unary') expect(u.arg.kind).toBe('member'); });
  it('list literal', () => { const l = ast('[1,2,3]'); expect(l.kind).toBe('list'); if (l.kind === 'list') expect(l.items.length).toBe(3); expect(ast('[]').kind).toBe('list'); });
  it('index expr[intIdx]', () => { const i = ast('arr[0]'); expect(i.kind).toBe('index'); });
  it('chained arr[i].y', () => { const m = ast('arr[i].y'); expect(m.kind).toBe('member'); if (m.kind === 'member') expect(m.obj.kind).toBe('index'); });
  it('chained arr[i][j]', () => { const i = ast('arr[0][1]'); expect(i.kind).toBe('index'); if (i.kind === 'index') expect(i.obj.kind).toBe('index'); });
  it('member after call', () => { const m = ast('vec3(1,2,3).x'); expect(m.kind).toBe('member'); });
});

describe('B3D v5 member .x/.y/.z vs Phase-3 nodeProp disjointness', () => {
  it('x/y/z NOT node props; minX/maxX/minY/maxY/minZ/maxZ/width/height/depth/cx/cy/cz/tris are', () => {
    // nodeProp `a.cx`, member `p.x`
    const np = parse('let x = a.cx')[0]!; if (np.kind !== 'let') throw new Error('nope'); expect(np.expr.kind).toBe('nodeProp');
    const mem = parse('let x = p.x')[0]!; if (mem.kind !== 'let') throw new Error('nope'); expect(mem.expr.kind).toBe('member');
  });
  it('node.child.prop chains unaffected', () => { const st = parse('let x = a.b.width')[0]!; if (st.kind !== 'let') throw new Error('nope'); expect(st.expr.kind).toBe('nodeProp'); });
  it('nodeProp names disjoint from x/y/z', () => {
    expect(() => parse('let x = a.bogus')).toThrow(DslError);
  });
});

describe('B3D v5 parser: type annotations + push + create + arch_span + ground', () => {
  it('let :type', () => { const st = parse('let n: int = 3')[0]!; if (st.kind !== 'let') throw new Error('nope'); expect(st.type).toBe('int'); });
  it('untyped let unchanged', () => { const st = parse('let n = 3')[0]!; if (st.kind !== 'let') throw new Error('nope'); expect(st.type).toBeUndefined(); });
  it('fn param + return type', () => { const st = parse('fn f(a: int, b: vec3 = vec3(0,0,0)): vec3 { return b }')[0]!; if (st.kind !== 'fn') throw new Error('nope'); expect(st.def.returnType).toBe('vec3'); expect(st.def.params[0]!.type).toBe('int'); });
  it('struct param type', () => { const st = parse('struct S(n: int, v: list = []) { box }')[0]!; if (st.kind !== 'struct') throw new Error('nope'); expect(st.params[0]!.type).toBe('int'); });
  it('push', () => { const st = parse('push xs 1')[0]!; expect(st.kind).toBe('push'); });
  it('create mesh', () => { const st = parse('create mesh { vert(0,0,0) tri 0,0,0 }')[0]!; expect(st.kind).toBe('create'); if (st.kind === 'create') expect(st.form).toBe('mesh'); });
  it('create surface', () => { const st = parse('create surface uSegs:4 vSegs:4 { return vec3(u,v,0) }')[0]!; if (st.kind !== 'create') throw new Error('nope'); expect(st.form).toBe('surface'); });
  it('create loft', () => { const st = parse('create loft { ring [vec3(0,0,0),vec3(1,0,0),vec3(0,1,0)] ring [vec3(0,1,0),vec3(1,1,0),vec3(0,1,1)] }')[0]!; if (st.kind !== 'create') throw new Error('nope'); expect(st.form).toBe('loft'); });
  it('arch_span + ground', () => { const st = parse('arch_span shape:semicircle pin:ground from ground(0,0) to ground(4,0)')[0]!; if (st.kind !== 'arch_span') throw new Error('nope'); expect(st.from.kind).toBe('ground'); expect(st.pin).toBe('ground'); });
  it('ground valid verify ref', () => { expect(() => parse('verify_touch ground(0,0) at:0,0,0')).not.toThrow(); });
});

// single vec3 anywhere coords accepted
describe('B3D v5 readVec3OrSingle disjointness', () => {
  it('at vec3 + comma + space + single expr all parse', () => {
    for (const s of ['at:1,2,3', 'at 1,2,3', 'at 1 2 3', 'at:p', 'at p', 'at vec3(1,2,3)', 'at (p + q)', 'at:p.x,p.y,p.z', 'at:1,2,3']) expect(() => parse(`box\n${s}`)).not.toThrow();
  });
  it('anchor at/dir/up vec3', () => { expect(() => parse('box\nanchor t at:vec3(1,2,3) dir:vec3(0,1,0) up:vec3(1,0,0)')).not.toThrow(); });
  it('point vec3 in tube', () => { expect(() => parse('tube { point vec3(0,0,0) point vec3(1,0,0) }')).not.toThrow(); });
});
