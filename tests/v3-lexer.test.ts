import { describe, it, expect } from 'vitest';
import { lex } from '../src/dsl/lexer';

const vals = (src: string): string[] => lex(src).filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value);
const syms = (src: string): string[] => lex(src).filter((t) => t.type === 'sym').map((t) => t.value);

describe('B3D v3 lexer: dot-access token', () => {
  it('emits single `.` sym for dot-access chains', () => {
    expect(vals('node.anchor')).toEqual(['node', '.', 'anchor']);
    expect(vals('step.post_top')).toEqual(['step', '.', 'post_top']);
    expect(vals('a.b.c')).toEqual(['a', '.', 'b', '.', 'c']);
    expect(syms('a.b')).toContain('.');
  });

  it('does NOT emit `.` for `..`, `..=`, or `.5`', () => {
    expect(vals('0..8')).toEqual(['0', '..', '8']);
    expect(vals('1..=3')).toEqual(['1', '..=', '3']);
    expect(vals('0..360 step 30')).toEqual(['0', '..', '360', 'step', '30']);
    expect(vals('1.5')).toEqual(['1.5']);
    expect(syms('1.5')).not.toContain('.');
    expect(syms('0..8')).not.toContain('.');
  });

  it('`.5` stays a number; `1.` stays a number', () => {
    const t = lex('.5 1.5 1.').filter((x) => x.type === 'number').map((x) => x.value);
    expect(t).toEqual(['.5', '1.5', '1.']);
    expect(syms('.5')).not.toContain('.');
  });

  it('`0..8` and `1..=3` unchanged; range not eaten by number lexing', () => {
    expect(lex('for i in 0..8 { }').filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value)).toContain('..');
    expect(lex('for i in 1..=3 { }').filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value)).toContain('..=');
  });

  it('`..=` checked before `..`; `.` not confused with range', () => {
    expect(vals('a..=b')).toEqual(['a', '..=', 'b']);
    expect(vals('a..b')).toEqual(['a', '..', 'b']);
    expect(vals('a.b')).toEqual(['a', '.', 'b']);
  });

  it('exponent forms unchanged', () => {
    expect(lex('1e3 1e-3 2E+4').filter((t) => t.type === 'number').map((t) => t.value)).toEqual(['1e3', '1e-3', '2E+4']);
  });
});
