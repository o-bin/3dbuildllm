import { describe, it, expect } from 'vitest';
import { lex } from '../src/dsl/lexer';
import { parse } from '../src/dsl/parser';
import { interpretSource } from '../src/dsl/interpreter';

const syms = (src: string): string[] => lex(src).filter((t) => t.type === 'sym').map((t) => t.value);

describe('v2 lexer: new operators + range', () => {
  it('tokenizes comparison / logic / modulo symbols', () => {
    expect(syms('a==b!=c<d<=e>f>=g')).toContain('==');
    expect(syms('a!=b')).toContain('!=');
    expect(syms('a<=b')).toContain('<=');
    expect(syms('a>=b')).toContain('>=');
    expect(syms('a && b')).toContain('&&');
    expect(syms('a || b')).toContain('||');
    expect(syms('!a')).toContain('!');
    expect(syms('a % b')).toContain('%');
  });

  it('single & or | are lex errors', () => {
    expect(() => lex('a & b')).toThrow();
    expect(() => lex('a | b')).toThrow();
  });

  it('ranges `..` and `..=` are not eaten by number lexing', () => {
    expect(lex('0..8').filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value)).toEqual(['0', '..', '8']);
    expect(lex('1..=3').filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value)).toEqual(['1', '..=', '3']);
    expect(lex('0..360 step 30').filter((t) => t.type !== 'nl' && t.type !== 'eof').map((t) => t.value)).toEqual(['0', '..', '360', 'step', '30']);
    // existing number forms unaffected
    expect(lex('.5 1. 1.5 1e3 1e-3 2E+4').filter((t) => t.type === 'number').map((t) => t.value)).toEqual(['.5', '1.', '1.5', '1e3', '1e-3', '2E+4']);
  });

  it('new keywords recognized', () => {
    const words = lex('struct for in step if else name true false').filter((t) => t.type === 'ident').map((t) => t.value);
    expect(words).toEqual(['struct', 'for', 'in', 'step', 'if', 'else', 'name', 'true', 'false']);
  });
});

describe('v2 commaMode: top-level commas only (nested calls)', () => {
  it('at:clamp(x,-1,1), 0.5, lerp(0,2,t) parses + interprets', () => {
    const stmts = parse('let x=1\nlet t=0.5\nbox\nat clamp(x,-1,1), 0.5, lerp(0,2,t)');
    expect(stmts.length).toBe(4);
    expect(interpretSource('let x=1\nlet t=0.5\nbox\nat clamp(x,-1,1), 0.5, lerp(0,2,t)').length).toBe(1);
  });

  it('key:atan2(y,x) inside vector does not split inner comma', () => {
    expect(interpretSource('box\nat atan2(1,1),0,0').length).toBe(1);
    expect(interpretSource('box\nscale clamp(2,0,1),1,lerp(1,3,0.5)').length).toBe(1);
  });

  it('array offset with nested calls + top-level commas', () => {
    expect(interpretSource('let t=0.5\nbox\narray count:2 offset:clamp(1,0,1),0,lerp(0,1,t)').length).toBe(2);
  });
});
