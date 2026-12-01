import { describe, it, expect } from 'vitest';
import { parse } from '../src/dsl/parser';
import { DslError } from '../src/dsl/errors';

describe('parser', () => {
  it('parses primitives with key:value params', () => {
    const [st] = parse('box width:2 height:3 widthSegments:4');
    expect(st!.kind).toBe('primitive');
    if (st!.kind === 'primitive') {
      expect(st!.prim).toBe('box');
      expect(st!.params.map((p) => p.key)).toEqual(['width', 'height', 'widthSegments']);
    }
  });

  it('parses mat + material', () => {
    const stmts = parse('mat red color:#ff0000 roughness:0.3 metalness:0.1\nmaterial red\nsphere');
    expect(stmts[0]!.kind).toBe('mat');
    expect(stmts[1]!.kind).toBe('material');
    if (stmts[1]!.kind === 'material') expect(stmts[1]!.name).toBe('red');
  });

  it('parses nested groups', () => {
    const stmts = parse('group a {\n box\n group b { sphere }\n}');
    expect(stmts.length).toBe(1);
    const g = stmts[0]!;
    expect(g.kind).toBe('group');
    if (g.kind === 'group') { expect(g.name).toBe('a'); expect(g.body.length).toBe(2); expect(g.body[1]!.kind).toBe('group'); }
  });

  it('parses let + uses it in expressions', () => {
    const stmts = parse('let a = 2\nbox width:a+1');
    expect(stmts[0]!.kind).toBe('let');
  });

  it('comma vector canonical + expression components', () => {
    const [st] = parse('sculpt mode:push at:(1+a),0,-0.5 radius:1 strength:1');
    expect(st!.kind).toBe('sculpt');
  });

  it('at statement + scale uniform + scale triple', () => {
    expect(parse('box\nat 1 0 0')[1]!.kind).toBe('at');
    expect(parse('box\nat 1,0,0')[1]!.kind).toBe('at');
    expect(parse('box\nscale 2')[1]!.kind).toBe('scale');
    expect(parse('box\nscale 1 2 3')[1]!.kind).toBe('scale');
  });

  it('mirror / array / radial', () => {
    expect(parse('box\nmirror x')[1]!.kind).toBe('mirror');
    expect(parse('box\narray count:3 offset:1,0,0')[1]!.kind).toBe('array');
    expect(parse('box\nradial count:4 axis:y')[1]!.kind).toBe('radial');
  });

  it('subdivide range is validated later; parses level', () => { expect(parse('box\nsubdivide level:2')[1]!.kind).toBe('subdivide'); });

  it('extrude/profile/lathe point blocks; node current after }', () => {
    const stmts = parse('extrude depth:0.5 {\n point 0 0\n point 1 0\n point 1 1\n}\nat 0 0 0');
    expect(stmts[0]!.kind).toBe('extrude');
    expect(stmts[1]!.kind).toBe('at');
    const prof = parse('profile { point 0 0 point 1 0 point 1 1 }')[0]!;
    expect(prof.kind).toBe('extrude');
    const lathe = parse('lathe segments:16 { point 0 0 point 1 0 point 1 1 point 0 1 }')[0]!;
    expect(lathe.kind).toBe('lathe');
  });

  it('unknown keyword -> DslError(parse) with line', () => {
    try { parse('box\nfrobnicate'); throw new Error('no'); } catch (e) {
      expect(e).toBeInstanceOf(DslError); expect((e as DslError).kind).toBe('parse'); expect((e as DslError).line).toBe(2);
    }
  });

  it('unclosed block -> DslError', () => { expect(() => parse('group g { box')).toThrow(DslError); expect(() => parse('extrude { point 0 0 point 1 0 point 1 1')).toThrow(DslError); });

  it('dir is plain IDENT (no + prefix)', () => { expect(parse('box\ndeform type:bend axis:y amount:90 dir:x')[1]!.kind).toBe('deform'); });
});
