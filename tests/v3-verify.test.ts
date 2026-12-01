import { describe, it, expect } from 'vitest';
import { interpret, interpretSource, type ContractResult } from '../src/dsl/interpreter';

function contracts(src: string): ContractResult[] { return interpret(src).contracts; }
const NL = '\n';

describe('B3D v3 contracts: InterpretResult.contracts + non-destructive', () => {
  it('records every verifier outcome { passed, kind, line, col, message }', () => {
    const r = interpret(['box name:a', 'verify_grounded a', 'assert 1==1', 'verify_apart a at:10,0,0 min:5'].join(NL));
    expect(r.contracts.length).toBe(3);
    for (const c of r.contracts) {
      expect(typeof c.passed).toBe('boolean');
      expect(['assert', 'verify_touch', 'verify_seated', 'verify_grounded', 'verify_apart']).toContain(c.kind);
      expect(c.line).toBeGreaterThan(0); expect(c.col).toBeGreaterThan(0); expect(typeof c.message).toBe('string');
    }
  });

  it('non-destructive: interpret() still returns nodes + does NOT throw on contract failure', () => {
    const r = interpret(['box name:a', 'verify_grounded a', 'verify_touch a at:99,99,99 tol:0.01', 'assert 1==2'].join(NL));
    expect(r.nodes.length).toBe(1);
    expect(r.nodes[0]!.kind).toBe('mesh');
    expect(r.contracts.some((c) => !c.passed)).toBe(true);
  });

  it('emit 0 triangles + no scene node', () => {
    const a = interpret('box');
    const b = interpret(['box', 'assert 1', 'verify_grounded nonexistent'].join(NL));
    expect(b.stats.tris).toBe(a.stats.tris); expect(b.stats.nodes).toBe(a.stats.nodes); expect(b.nodes.length).toBe(1);
  });

  it('nested inside struct + group + scene scope', () => {
    const src = [
      'struct S() {',
      '  box name:inner height:1',
      '  anchor top at:0,1,0',
      '  assert 1',
      '  verify_grounded inner tol:10',
      '}',
      'group g {',
      '  S()',
      '  verify_touch S.inner.top S.inner.top tol:0.01',
      '}',
      'assert 2 > 1',
    ].join(NL);
    const r = interpret(src);
    expect(r.contracts.length).toBe(4);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
  });
});

describe('B3D v3 assert', () => {
  it('truthiness: passed iff evalExpr !== 0', () => {
    expect(contracts('assert 1')[0]!.passed).toBe(true);
    expect(contracts('assert 5')[0]!.passed).toBe(true);
    expect(contracts('assert -1')[0]!.passed).toBe(true);
    expect(contracts('assert 1==1')[0]!.passed).toBe(true);
    expect(contracts('assert 0')[0]!.passed).toBe(false);
    expect(contracts('assert 1==2')[0]!.passed).toBe(false);
    expect(contracts('assert 1 && 0')[0]!.passed).toBe(false);
  });

  it('assert with expressions + scope + fn', () => {
    expect(contracts(['let k=3', 'assert k*2==6'].join(NL))[0]!.passed).toBe(true);
    expect(contracts(['fn f(x)=x*2', 'assert f(3)==6'].join(NL))[0]!.passed).toBe(true);
    expect(contracts('for i in 0..3 { assert i >= 0 }').every((c) => c.passed)).toBe(true);
  });

  it('assert kind + line', () => { const c = contracts(['box', 'assert 0'].join(NL))[0]!; expect(c.kind).toBe('assert'); expect(c.line).toBe(2); });
});

describe('B3D v3 verify_touch', () => {
  it('3D Euclidean distance <= tol (default 0.02)', () => {
    expect(contracts('verify_touch at:0,0,0 at:0,0,0')[0]!.passed).toBe(true);
    expect(contracts('verify_touch at:0,0,0 at:0.01,0,0')[0]!.passed).toBe(true);
    expect(contracts('verify_touch at:0,0,0 at:0.1,0,0')[0]!.passed).toBe(false);
    expect(contracts('verify_touch at:0,0,0 at:1,1,1 tol:2')[0]!.passed).toBe(true);
    expect(contracts('verify_touch at:0,0,0 at:1,1,1 tol:1')[0]!.passed).toBe(false);
  });

  it('refs: node.anchor | at:x,y,z | node bbox center', () => {
    const src = [
      'box name:a width:2 height:2 depth:2',
      'anchor top at:0,1,0',
      'verify_touch a.top at:0,1,0 tol:0.001',
      'verify_touch a at:0,0,0 tol:0.001',
      'verify_touch at:5,0,0 at:5,0,0',
    ].join(NL);
    const c = contracts(src);
    expect(c[0]!.passed).toBe(true);
    expect(c[1]!.passed).toBe(true);
    expect(c[2]!.passed).toBe(true);
  });

  it('measured distance in message', () => {
    const c = contracts('verify_touch at:0,0,0 at:3,4,0 tol:1')[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/distance=5/);
  });
});

describe('B3D v3 verify_seated', () => {
  it('top.worldMinY ~= base.worldMaxY + XZ overlap', () => {
    const src = [
      'box name:base width:2 height:1 depth:2', 'at 0,0,0',
      'box name:top width:1 height:1 depth:1', 'at 0,1,0',
      'verify_seated top base tol:0.03',
    ].join(NL);
    expect(contracts(src)[0]!.passed).toBe(true);
  });

  it('fails if |top.worldMinY - base.worldMaxY| > tol', () => {
    const src = ['box name:base width:2 height:1 depth:2', 'box name:top width:1 height:1 depth:1', 'at 0,1.1,0', 'verify_seated top base tol:0.03'].join(NL);
    expect(contracts(src)[0]!.passed).toBe(false);
  });

  it('fails on XZ non-overlap (side-floating false positive)', () => {
    const src = ['box name:base width:1 height:1 depth:1', 'at 0,0,0', 'box name:top width:1 height:1 depth:1', 'at 5,1,0', 'verify_seated top base tol:0.03'].join(NL);
    const c = contracts(src)[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/overlap/i);
  });

  it('XZ non-overlap on Z also fails', () => {
    const src = ['box name:base width:1 height:1 depth:1', 'box name:top width:1 height:1 depth:1', 'at 0,1,5', 'verify_seated top base'].join(NL);
    expect(contracts(src)[0]!.passed).toBe(false);
  });

  it('tol param', () => {
    const src = ['box name:base width:2 height:1 depth:2', 'box name:top width:1 height:1 depth:1', 'at 0,1.02,0', 'verify_seated top base tol:0.1'].join(NL);
    expect(contracts(src)[0]!.passed).toBe(true);
  });
});

describe('B3D v3 verify_grounded', () => {
  it('|node.worldMinY| <= tol (default 0.03)', () => {
    expect(contracts(['box name:a', 'at 0,0.5,0', 'verify_grounded a tol:10'].join(NL))[0]!.passed).toBe(true);
  });
  it('grounded box at y=0', () => {
    expect(contracts(['box name:a height:1', 'at 0,0.5,0', 'verify_grounded a tol:0.03'].join(NL))[0]!.passed).toBe(true);
  });
  it('not grounded', () => { expect(contracts(['box name:a height:1', 'at 0,2,0', 'verify_grounded a'].join(NL))[0]!.passed).toBe(false); });
  it('tol', () => { expect(contracts(['box name:a height:1', 'at 0,0.5,0', 'verify_grounded a tol:1'].join(NL))[0]!.passed).toBe(true); });
  it('measured |worldMinY|', () => {
    const c = contracts(['box name:a height:1', 'at 0,3,0', 'verify_grounded a'].join(NL))[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/worldMinY/);
  });
});

describe('B3D v3 verify_apart', () => {
  it('fails when separation < min (default 0); passes when disjoint', () => {
    expect(contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 5,0,0', 'verify_apart a b min:4'].join(NL))[0]!.passed).toBe(true);
    expect(contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 5,0,0', 'verify_apart a b min:4.1'].join(NL))[0]!.passed).toBe(false);
    expect(contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 5,0,0', 'verify_apart a b'].join(NL))[0]!.passed).toBe(true);
  });

  it('detects accidentally buried / interpenetrating meshes', () => {
    expect(contracts(['box name:a size:4', 'box name:b size:1', 'verify_apart a b'].join(NL))[0]!.passed).toBe(false);
    expect(contracts(['box name:a size:2', 'box name:b size:2', 'at 1,0,0', 'verify_apart a b'].join(NL))[0]!.passed).toBe(false);
    expect(contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 1,0,0', 'verify_apart a b min:0'].join(NL))[0]!.passed).toBe(true);
    expect(contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 1,0,0', 'verify_apart a b min:0.1'].join(NL))[0]!.passed).toBe(false);
  });

  it('negative min allows slight contact', () => {
    expect(contracts(['box name:a size:2', 'box name:b size:2', 'at 1,0,0', 'verify_apart a b min:-1'].join(NL))[0]!.passed).toBe(true);
  });

  it('measured separation', () => {
    const c = contracts(['box name:a', 'at 0,0,0', 'box name:b', 'at 10,0,0', 'verify_apart a b min:100'].join(NL))[0]!;
    expect(c.passed).toBe(false); expect(c.message).toMatch(/separation/);
  });
});

describe('B3D v3 verify inside `for` loops + two-phase binding', () => {
  it('nested inside for', () => {
    const src = [
      'for i in 0..3 {',
      '  box name:step size:1',
      '  at i*2,0,0',
      '  verify_grounded step tol:10',
      '}',
    ].join(NL);
    const c = contracts(src);
    expect(c.length).toBe(3); expect(c.every((x) => x.passed)).toBe(true);
  });

  // SAFEGUARD #1: per-iteration concrete binding in phase 1; phase 2 eval after matrices settle.
  it('a failing verify_touch in iteration 0 is caught even when iteration 1 passes', () => {
    const src = [
      'for i in 0..2 {',
      '  box name:rail size:0.1',
      '  if i == 0 { at 99,0,0 } else { at i,0,0 }',
      '  verify_touch rail at:i,0,0 tol:0.001',
      '}',
    ].join(NL);
    const c = contracts(src);
    expect(c.length).toBe(2);
    expect(c[0]!.passed).toBe(false); // iteration 0 captured + checked independently in phase 2
    expect(c[1]!.passed).toBe(true);  // iteration 1 passes
  });

  it('concrete node refs captured at statement time (not re-looked-up globally in phase 2)', () => {
    const src = [
      'for i in 0..3 {',
      '  box name:step size:1',
      '  at i, 0, 0',
      '  verify_touch step at:i,0,0 tol:0.001',
      '}',
    ].join(NL);
    const c = contracts(src);
    expect(c.length).toBe(3);
    expect(c.every((x) => x.passed)).toBe(true);
  });

  it('phase 2 runs after parent at/rot/scale matrices settle', () => {
    const src = [
      'struct S() {',
      '  box name:inner size:1',
      '  anchor top at:0,1,0',
      '  verify_touch inner.top inner.top tol:0.001',
      '}',
      'S(name:s)',
      'at 100,0,0',
      'scale 3',
    ].join(NL);
    expect(contracts(src)[0]!.passed).toBe(true);
  });
});

describe('B3D v3 verifiers: no trait/impl syntax', () => {
  it('trait / impl are not keywords; verifiers are standalone statements', () => {
    expect(() => interpretSource('trait X {}')).toThrow();
    expect(() => interpretSource('impl X {}')).toThrow();
    expect(() => interpretSource(['box', 'assert 1'].join(NL))).not.toThrow();
  });
});
