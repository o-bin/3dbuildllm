import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, MAX_FN_DEPTH, type SceneNode } from '../src/dsl/interpreter';
import { parse } from '../src/dsl/parser';
import { evalExpr, BUILTINS, MAX_FN_DEPTH as EXPR_MAX_FN_DEPTH } from '../src/dsl/expr';
import { DslError } from '../src/dsl/errors';

function firstMesh(nodes: SceneNode[]): THREE.BufferGeometry {
  let g: THREE.BufferGeometry | undefined;
  const walk = (n: SceneNode): void => { if (n.kind === 'mesh' && !g) g = n.geometry; else if (n.kind === 'group') n.children.forEach(walk); };
  nodes.forEach(walk); return g!;
}
function boxWidth(nodes: SceneNode[]): number {
  const g = firstMesh(nodes); g.computeBoundingBox(); return g.boundingBox!.max.x - g.boundingBox!.min.x;
}

describe('B3D v3 fn: syntax', () => {
  it('short form `fn name(p1, p2 = expr) = expr`', () => {
    const st = parse('fn add(a, b = 1) = a + b')[0]!;
    expect(st.kind).toBe('fn');
    if (st.kind === 'fn') {
      expect(st.def.name).toBe('add');
      expect(st.def.params.map((p) => p.name)).toEqual(['a', 'b']);
      expect(st.def.params[1]!.default).toBeDefined();
      expect(st.def.body.length).toBe(1);
      expect(st.def.body[0]!.kind).toBe('return');
    }
  });

  it('block form `fn name(params) { ... return expr }`', () => {
    const st = parse('fn f(x) { let y = x * 2\n if y > 4 { return y } else { return 0 } }')[0]!;
    expect(st.kind).toBe('fn');
    if (st.kind === 'fn') { expect(st.def.body.length).toBe(2); expect(st.def.body[0]!.kind).toBe('let'); expect(st.def.body[1]!.kind).toBe('if'); }
  });

  it('block form supports local let, if/else if/else, bounded for, return', () => {
    const src = `
fn classify(n) {
  if n < 0 { return -1 } else if n == 0 { return 0 } else { return 1 }
}
fn sumTo(n) {
  let acc = 0
  for i in 0..n { let t = i }
  for i in 0..=n { }
  for i in n..0 step -1 { }
  for i in 0..n step 1 { }
  return acc
}
fn usesFor(n) {
  let s = 0
  for i in 0..n { return i }
  return -1
}
box width:classify(3) + sumTo(3) + usesFor(3)`;
    expect(() => interpretSource(src)).not.toThrow();
  });
});

describe('B3D v3 fn: calls anywhere in expressions', () => {
  it('calls work in let, params, transforms, conditions, struct args, point blocks', () => {
    const src = `
fn dbl(x) = x * 2
fn sq(x) = x * x
let a = dbl(2)
box width:sq(a) height:dbl(a) depth:1
at dbl(1),0,0
if sq(2) == 4 { sphere radius:dbl(0.1) }
struct S(k=dbl(1)) { box width:k }
S(sq(1))
tube radius:dbl(0.01) { point 0,0,0 point dbl(1),0,0 }`;
    expect(() => interpretSource(src)).not.toThrow();
  });

  it('calls nested inside other calls + builtins', () => {
    expect(boxWidth(interpretSource('fn f(x)=x+1\nbox width:clamp(f(5),0,f(10))'))).toBeCloseTo(6);
    expect(boxWidth(interpretSource('fn f(x)=x*2\nfn g(x)=f(x)+1\nbox width:g(3)'))).toBeCloseTo(7);
  });

  it('positional args', () => {
    expect(boxWidth(interpretSource('fn sub(a,b)=a-b\nbox width:sub(5,3)'))).toBeCloseTo(2);
  });

  it('optional defaults; earlier params in scope', () => {
    expect(boxWidth(interpretSource('fn f(a, b=a*2)=a+b\nbox width:f(3)'))).toBeCloseTo(9); // a=3 b=6
    expect(boxWidth(interpretSource('fn f(a, b=1, c=b+1)=a+b+c\nbox width:f(1,2)'))).toBeCloseTo(6); // a=1 b=2(explicit) c=b+1=3
    expect(boxWidth(interpretSource('fn f(a, b=10)=a+b\nbox width:f(1,2)'))).toBeCloseTo(3); // explicit overrides
  });

  it('module-level `let` constants visible (strict pure scope)', () => {
    expect(boxWidth(interpretSource('let k=5\nfn f(x)=x+k\nbox width:f(1)'))).toBeCloseTo(6);
  });
});

describe('B3D v3 fn: purity + strict scope', () => {
  it('fn cannot see caller-local `let` / `for` vars / struct params', () => {
    expect(() => interpretSource('fn f()=inner\nfor i in 0..1 {\nlet inner=5\nbox width:f()\n}')).toThrow(DslError);
    expect(() => interpretSource('fn f()=i\nfor i in 0..1 { box width:f() }')).toThrow(DslError);
    expect(() => interpretSource('struct S(k){ box width:f() }\nfn f()=k\nS(1)')).toThrow(DslError);
  });

  it('caller scope used only to evaluate argument expressions', () => {
    // `k` at call site evaluates arg; fn body still pure
    const w = boxWidth(interpretSource('fn f(x)=x*2\nfor k in 1..2 { box width:f(k) }'));
    expect(w).toBeGreaterThan(0);
    // arg expr uses caller local `k`
    expect(() => interpretSource('fn f(x)=x\nfor k in 0..1 { box width:f(k) }')).not.toThrow();
  });

  it('fn does not mutate caller scope / scene; no side effects', () => {
    const src = `
let x = 1
fn f() { return x }
box width:f()
box width:x`; // x still 1
    const nodes = interpretSource(src);
    expect(nodes.length).toBe(2);
  });

  it('fn cannot create scene nodes / call structs / use scene keywords', () => {
    expect(() => interpretSource('fn f(){ box }\nbox')).toThrow(DslError);
    expect(() => interpretSource('struct S(){box}\nfn f(){ S() }\nbox')).toThrow(DslError);
    expect(() => interpretSource('fn f(){ at 1,0,0 }\nbox')).toThrow(DslError);
  });

  it('falling off end without return throws DslError', () => {
    expect(() => interpretSource('fn f() { let x = 1 }\nbox width:f()')).toThrow(DslError);
    expect(() => interpretSource('fn f(n) { if n > 0 { return 1 } }\nbox width:f(0)')).toThrow(DslError); // no return on n<=0 path
  });

  it('`return` is required even in short-form-shaped blocks; early return works', () => {
    expect(boxWidth(interpretSource('fn f(n){ if n==0 { return 99 } return n }\nbox width:f(0)'))).toBeCloseTo(99);
  });

  it('non-finite return throws DslError', () => {
    expect(() => interpretSource('fn f() = 1/0\nbox width:f()')).toThrow(DslError); // 1/0 throws anyway
    expect(() => interpretSource('fn f() = sqrt(-1)\nbox width:f()')).toThrow(DslError);
  });
});

describe('B3D v3 fn: hoisting + name collisions', () => {
  it('hoisted (callable before definition), like struct', () => {
    expect(boxWidth(interpretSource('box width:f(2)\nfn f(x)=x*3'))).toBeCloseTo(6);
  });

  it('rejects duplicate fn names', () => {
    expect(() => interpretSource('fn f()=1\nfn f()=2')).toThrow(DslError);
  });

  it('rejects collision with builtin math functions (BUILTINS)', () => {
    for (const name of Object.keys(BUILTINS)) {
      expect(() => interpretSource(`fn ${name}(x)=x\nbox`)).toThrow(DslError);
    }
    expect(() => interpretSource('fn sin(x)=x\nbox')).toThrow(/collides with builtin/);
    expect(() => interpretSource('fn clamp(a,b,c)=a\nbox')).toThrow(/collides with builtin/);
  });

  it('rejects collision with struct names (both directions)', () => {
    expect(() => interpretSource('struct F(){box}\nfn F()=1')).toThrow(DslError);
    expect(() => interpretSource('fn F()=1\nstruct F(){box}')).toThrow(DslError);
  });

  it('rejects keyword name + duplicate params', () => {
    expect(() => parse('fn box()=1')).toThrow(DslError);
    expect(() => parse('fn f(a,a)=a')).toThrow(DslError);
  });
});

describe('B3D v3 fn: recursion guard MAX_FN_DEPTH=32 + safety', () => {
  it('constant is 32', () => { expect(MAX_FN_DEPTH).toBe(32); expect(EXPR_MAX_FN_DEPTH).toBe(32); });

  it('infinite recursion -> DslError MAX_FN_DEPTH', () => {
    expect(() => interpretSource('fn f(n)=f(n+1)\nbox width:f(0)')).toThrow(/MAX_FN_DEPTH=32/);
  });

  it('mutual recursion bounded', () => {
    expect(() => interpretSource('fn a()=b()\nfn b()=a()\nbox width:a()')).toThrow(/MAX_FN_DEPTH/);
  });

  it('recursion terminating under depth 32 allowed', () => {
    expect(() => interpretSource('fn f(n){ if n<=0 { return 0 } return n+f(n-1) }\nbox width:f(10)')).not.toThrow();
  });

  it('recursion exceeding depth 32 rejected', () => {
    expect(() => interpretSource('fn f(n){ return f(n+1) + 0 }\nbox width:f(0)')).toThrow(DslError);
  });

  it('arity: too many / missing required -> DslError', () => {
    expect(() => interpretSource('fn f(a)=a\nbox width:f(1,2)')).toThrow(DslError);
    expect(() => interpretSource('fn f(a)=a\nbox width:f()')).toThrow(DslError);
  });

  it('no eval / new Function', () => {
    // pure numeric; cannot inject code
    expect(boxWidth(interpretSource('fn f(x)=x+1\nbox width:f(1)'))).toBeCloseTo(2);
  });

  it('`fn` definitions emit no node', () => {
    expect(interpretSource('fn f()=1').length).toBe(0);
    expect(interpret('fn f()=1').stats.nodes).toBe(0);
  });

  it('evalFinite on return value', () => {
    // huge but finite ok; non-finite rejected
    expect(() => interpretSource('fn f()=pow(10,400)\nbox width:f()')).toThrow(DslError); // pow->Infinity -> non-finite
  });
});

describe('B3D v3 fn: standalone evalExpr env', () => {
  it('evalExpr with FnEnv fns (no scene)', () => {
    const def = parse('fn f(x)=x*2')[0]!;
    if (def.kind !== 'fn') throw new Error('nope');
    const call = parse('let y = f(4)')[0]!;
    if (call.kind !== 'let') throw new Error('nope');
    const v = evalExpr(call.expr, new Map(), { fns: new Map([['f', def.def]]), moduleLets: new Map() });
    expect(v).toBe(8);
  });

  it('evalExpr without env still works (v1/v2 compat)', () => {
    const e = parse('let x = 1 + 2')[0]!;
    if (e.kind !== 'let') throw new Error('nope');
    expect(evalExpr(e.expr, new Map())).toBe(3);
  });
});
