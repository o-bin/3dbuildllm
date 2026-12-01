import { describe, it, expect } from 'vitest';
import { lex } from '../src/dsl/lexer';
import { DslError } from '../src/dsl/errors';

describe('lexer', () => {
  it('tokenizes keywords, numbers, idents, symbols, key:value', () => {
    const t = lex('box width:1.5 height:2');
    expect(t.map((x) => x.value)).toEqual(['box', 'width', ':', '1.5', 'height', ':', '2', '\n', '']);
    expect(t[0]!.type).toBe('ident');
    expect(t[2]!.type).toBe('sym');
    expect(t[3]!.type).toBe('number');
    expect(t[t.length - 1]!.type).toBe('eof');
  });

  it('strips # comments to end of line', () => {
    const t = lex('box # a comment\nsphere # another');
    expect(t.filter((x) => x.type !== 'nl' && x.type !== 'eof').map((x) => x.value)).toEqual(['box', 'sphere']);
  });

  it('treats #hex after : as color, not comment', () => {
    const t = lex('mat m color:#ff8800');
    const color = t.find((x) => x.type === 'color');
    expect(color?.value).toBe('#ff8800');
    expect(lex('color:#abc').find((x) => x.type === 'color')?.value).toBe('#abc');
    expect(lex('color:#aabbccdd').find((x) => x.type === 'color')?.value).toBe('#aabbccdd');
  });

  it('# at line start is a comment', () => {
    expect(lex('#fff is a comment\nbox').filter((x) => x.value === 'box').length).toBe(1);
  });

  it('numbers incl .5, 1., exponent', () => {
    const vals = lex('.5 1. 1.5 1e3 1e-3 2E+4').filter((x) => x.type === 'number').map((x) => x.value);
    expect(vals).toEqual(['.5', '1.', '1.5', '1e3', '1e-3', '2E+4']);
  });

  it('tracks 1-based line numbers', () => {
    const t = lex('box\n\nsphere');
    const sph = t.find((x) => x.value === 'sphere');
    expect(sph?.line).toBe(3);
  });

  it('emits block braces and commas', () => {
    const vals = lex('group g {\n point 0,0\n}').filter((x) => x.type === 'sym').map((x) => x.value);
    expect(vals).toContain('{'); expect(vals).toContain('}'); expect(vals).toContain(',');
  });

  it('throws DslError(lex) on unexpected character', () => {
    expect(() => lex('box @')).toThrow(DslError);
    try { lex('box @'); } catch (e) { expect((e as DslError).kind).toBe('lex'); expect((e as DslError).line).toBe(1); }
  });
});
