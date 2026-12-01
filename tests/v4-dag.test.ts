import { describe, it, expect } from 'vitest';
import { interpret, anchorWorld, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

function find(nodes: SceneNode[], name: string): SceneNode | undefined {
  for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } }
  return undefined;
}

function chainSrc(crownZ: number): string {
  return `
group lantern {
  cylinder radius:0.1 height:0.2 name:cap
  anchor top_socket at:0,0.1,0
  at 0,2,0
}
cylinder radius:0.02 height:1 name:hang_rod
anchor top at:0,0.5,0
anchor bottom at:0,-0.5,0
group crown {
  cylinder radius:0.1 height:0.1 name:boss
  anchor suspend at:0,0,0
}
at 0,4,${crownZ}
# chained assemblies crown -> hang_rod -> lantern, source order NOT topo order:
link lantern.cap.top_socket to hang_rod.bottom
link hang_rod.top to crown.boss.suspend
`;
}

describe('B3D v4 4-phase DAG execution pipeline', () => {
  it('Phase 2 topological order: chained assemblies propagate (crown -> hang_rod -> lantern)', () => {
    const r = interpret(chainSrc(0));
    const cap = find(r.nodes, 'cap')!; const rod = find(r.nodes, 'hang_rod')!; const boss = find(r.nodes, 'boss')!;
    // hang_rod.top snapped to crown.boss.suspend
    expect(anchorWorld(rod, 'top').distanceTo(anchorWorld(boss, 'suspend'))).toBeLessThan(1e-6);
    // lantern.cap.top_socket snapped to hang_rod.bottom (which moved!)
    expect(anchorWorld(cap, 'top_socket').distanceTo(anchorWorld(rod, 'bottom'))).toBeLessThan(1e-6);
  });

  it('moving upstream by 0.001 automatically pulls downstream children', () => {
    const base = interpret(chainSrc(0));
    const moved = interpret(chainSrc(0.001));
    const capA = anchorWorld(find(base.nodes, 'cap')!, 'top_socket');
    const capB = anchorWorld(find(moved.nodes, 'cap')!, 'top_socket');
    expect(capB.z - capA.z).toBeCloseTo(0.001, 5);
    // still connected downstream
    const rod = find(moved.nodes, 'hang_rod')!; const cap = find(moved.nodes, 'cap')!;
    expect(anchorWorld(cap, 'top_socket').distanceTo(anchorWorld(rod, 'bottom'))).toBeLessThan(1e-6);
  });

  it('Phase-1 source order independent (link before target transforms)', () => {
    // link appears before `at` on target in source? `at` on crown after links -> links applied Phase 2 after Phase 1
    const r = interpret(`
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,0,0
link a.t to b.t
at 0,3,0
`);
    // NOTE: link captures concrete ref; `at 0,3,0` applied to `b` in Phase 1 BEFORE Phase 2? `at` after link in source...
    // `at` applies to scope.current (b) at that point; then Phase 2 uses settled matrix.
    const a = find(r.nodes, 'a')!; const b = find(r.nodes, 'b')!;
    expect(anchorWorld(a, 't').distanceTo(anchorWorld(b, 't'))).toBeLessThan(1e-6);
  });

  it('cycle detection: A -> B -> A throws DslError with line/col', () => {
    try {
      interpret(`
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,0,0
link a.t to b.t
link b.t to a.t`);
      throw new Error('no throw');
    } catch (e) {
      expect(e).toBeInstanceOf(DslError);
      expect((e as DslError).line).toBeGreaterThan(0); expect((e as DslError).col).toBeGreaterThan(0);
      expect((e as DslError).message).toMatch(/cycle/i);
    }
  });

  it('self-cycle A -> A throws DslError', () => {
    expect(() => interpret('box name:a\nanchor t at:0,0,0\nlink a.t to a.t')).toThrow(/cycle|self/i);
  });

  it('over-constraint: same owner targeted by multiple link -> DslError', () => {
    expect(() => interpret(`
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,0,0
box name:c
anchor t at:0,0,0
link a.t to b.t
link a.t to c.t`)).toThrow(/over-constraint/i);
  });

  it('over-constraint: link + link_span on same node -> DslError', () => {
    expect(() => interpret(`
cylinder radius:0.05 height:1 name:bar
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,1,0
link bar to a.t
link_span bar from a.t to b.t`)).toThrow(/over-constraint/i);
  });

  it('a node used as target any number of times is NOT over-constrained', () => {
    const r = interpret(`
box name:anchor_box
anchor t at:0,0,0
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,0,0
link a.t to anchor_box.t
link b.t to anchor_box.t
`);
    expect(r.nodes.length).toBe(3);
    const t = anchorWorld(find(r.nodes, 'anchor_box')!, 't');
    expect(anchorWorld(find(r.nodes, 'a')!, 't').distanceTo(t)).toBeLessThan(1e-6);
    expect(anchorWorld(find(r.nodes, 'b')!, 't').distanceTo(t)).toBeLessThan(1e-6);
  });

  it('for-loop independent per-iteration capture (not global re-lookup)', () => {
    const r = interpret(`
for i in 0..3 {
  box name:step size:1
  at i*2,0,0
  anchor top at:0,0.5,0
  cylinder radius:0.05 height:1 name:post
  at i*2,5,0
  anchor bottom at:0,-0.5,0
  link post.bottom to step.top
  anchor top at:0,0.5,0
}
`);
    const posts = r.nodes.filter((n) => n.name === 'post');
    expect(posts.length).toBe(3);
    const steps = r.nodes.filter((n) => n.name === 'step');
    // each post snapped to its own iteration's step.top
    for (let i = 0; i < 3; i++) {
      expect(anchorWorld(posts[i]!, 'bottom').distanceTo(anchorWorld(steps[i]!, 'top'))).toBeLessThan(1e-6);
    }
  });

  it('link inside struct body, nested scope', () => {
    const r = interpret(`
struct Pin() { cylinder radius:0.02 height:0.2 name:body
  anchor tip at:0,0.1,0 }
Pin(name:pin)
box name:surface
anchor t at:0,1,0
link pin.body.tip to surface.t
`);
    expect(anchorWorld(find(r.nodes, 'body')!, 'tip').distanceTo(anchorWorld(find(r.nodes, 'surface')!, 't'))).toBeLessThan(1e-6);
  });

  it('Phase 3 runs on final settled matrices (contract sees post-link positions)', () => {
    const r = interpret(`
box name:a
anchor t at:0,0,0
box name:b
anchor t at:0,0,0
link a.t to at:5,0,0
verify_touch a.t at:5,0,0 tol:0.001
assert a.cx == 5 || a.cx == 4.5 || a.minX >= 4
`);
    expect(r.contracts.every((c) => c.passed)).toBe(true);
  });

  it('link/link_span emit 0 triangles + no contracts', () => {
    const plain = interpret('box name:a\nbox name:b').stats;
    const withLink = interpret('box name:a\nanchor t at:0,0,0\nbox name:b\nanchor t at:0,0,0\nlink a.t to b.t').stats;
    expect(withLink.tris).toBe(plain.tris); expect(withLink.nodes).toBe(plain.nodes);
  });
});
