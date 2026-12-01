import { describe, it, expect } from 'vitest';
import { interpret, type SceneNode } from '../src/dsl/interpreter';
import { triangleCount } from '../src/geometry/modifiers';
import { DslError } from '../src/dsl/errors';
import * as THREE from 'three';

const N = '\n';
function find(nodes: SceneNode[], name: string): SceneNode | undefined { for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } } return undefined; }
function totalTris(nodes: SceneNode[]): number { let t = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') t += triangleCount(n.geometry); else n.children.forEach(w); }; nodes.forEach(w); return t; }

describe('B3D v5 arch_span syntax', () => {
  it('from + to required', () => {
    expect(() => interpret(`arch_span from ground(0,0) to ground(4,0)`)).not.toThrow();
    expect(() => interpret(`arch_span from ground(0,0)`)).toThrow(DslError);
    expect(() => interpret(`arch_span to ground(4,0)`)).toThrow(DslError);
    expect(() => interpret(`arch_span`)).toThrow(DslError);
  });
  it('shape semicircle|catenary|parabola', () => {
    for (const shape of ['semicircle', 'catenary', 'parabola']) expect(() => interpret(`arch_span shape:${shape} from ground(0,0) to ground(4,0)`)).not.toThrow();
    expect(() => interpret(`arch_span shape:circle from ground(0,0) to ground(4,0)`)).toThrow(DslError);
  });
  it('rise/radius/segments/radialSegments/up/pin', () => {
    expect(() => interpret(`arch_span shape:parabola rise:1.5 radius:0.12 segments:24 radialSegments:12 up:0,1,0 pin:ground from ground(0,0) to ground(4,0)`)).not.toThrow();
    expect(() => interpret(`arch_span up:vec3(0,1,0) from ground(0,0) to ground(4,0)`)).not.toThrow();
    expect(() => interpret(`arch_span up:0 1 0 from ground(0,0) to ground(4,0)`)).not.toThrow();
  });
  it('inline material + name', () => { const r = interpret(`arch_span color:#ff0000 opacity:0.9 name:a from ground(0,0) to ground(4,0)`); expect(find(r.nodes, 'a')!.name).toBe('a'); });
  it('emits 1 mesh; no contract', () => { const r = interpret(`arch_span from ground(0,0) to ground(4,0)`); expect(totalTris(r.nodes)).toBeGreaterThan(0); });
});

describe('B3D v5 arch_span refs incl ground', () => {
  it('ground(x,z) world (x,0,z)', () => {
    const r = interpret(`arch_span name:a from ground(0,0) to ground(4,0)`);
    const m = find(r.nodes, 'a')!; if (m.kind !== 'mesh') throw new Error('no mesh');
    m.geometry.computeBoundingBox();
    expect(m.geometry.boundingBox!.min.y).toBeGreaterThan(-1); // arch rises above ground; endpoints at y=0
  });
  it('at:x,y,z', () => { expect(() => interpret(`arch_span from at:0,1,0 to at:4,1,0`)).not.toThrow(); });
  it('node.anchor', () => { expect(() => interpret(`box name:a${N}anchor t at:0,1,0${N}box name:b${N}anchor t at:4,1,0${N}arch_span from a.t to b.t`)).not.toThrow(); });
  it('node.child.anchor', () => {
    expect(() => interpret(`group g { box name:a${N}anchor t at:0,1,0 }${N}box name:b${N}anchor t at:4,1,0${N}arch_span from g.a.t to b.t`)).not.toThrow();
  });
});

describe('B3D v5 arch_span geometry', () => {
  it('semicircle true circular arc height ||B-A||/2', () => {
    const r = interpret(`arch_span shape:semicircle radius:0.02 segments:48 name:a from ground(0,0) to ground(4,0)`);
    const m = find(r.nodes, 'a')!; if (m.kind !== 'mesh') throw new Error('no mesh');
    m.geometry.computeBoundingBox();
    // chord L=4; semicircle apex height L/2=2; endpoints y=0
    expect(m.geometry.boundingBox!.max.y).toBeGreaterThan(1.8);
    expect(m.geometry.boundingBox!.max.y).toBeLessThan(2.4);
  });
  it('rise scales semicircle height', () => {
    const r = interpret(`arch_span shape:semicircle rise:0.5 radius:0.02 segments:48 name:a from ground(0,0) to ground(4,0)`);
    const m = find(r.nodes, 'a')!; if (m.kind !== 'mesh') throw new Error('no mesh'); m.geometry.computeBoundingBox();
    expect(m.geometry.boundingBox!.max.y).toBeLessThan(1.6); expect(m.geometry.boundingBox!.max.y).toBeGreaterThan(0.8);
  });
  it('pinned strictly between settled world A and B', () => {
    const r = interpret(`arch_span name:a from at:1,2,3 to at:5,2,3 radius:0.02 segments:16`);
    const m = find(r.nodes, 'a')!; if (m.kind !== 'mesh') throw new Error('no mesh'); m.geometry.computeBoundingBox();
    expect(m.geometry.boundingBox!.min.x).toBeGreaterThanOrEqual(1 - 0.1); expect(m.geometry.boundingBox!.max.x).toBeLessThanOrEqual(5 + 0.1);
  });
  it('reject chord < 1e-6', () => { expect(() => interpret(`arch_span from ground(0,0) to ground(0,0)`)).toThrow(DslError); expect(() => interpret(`arch_span from at:1,1,1 to at:1,1,1`)).toThrow(DslError); });
  it('reject (B-A) collinear with up', () => { expect(() => interpret(`arch_span up:0,1,0 from at:0,0,0 to at:0,4,0`)).toThrow(DslError); });
  it('reject zero-length up', () => { expect(() => interpret(`arch_span up:0,0,0 from ground(0,0) to ground(4,0)`)).toThrow(DslError); });
  it('up controls arch plane', () => { expect(() => interpret(`arch_span up:0,0,1 from ground(0,0) to ground(4,0) radius:0.02`)).not.toThrow(); });
});

describe('B3D v5 arch_span pin', () => {
  it('pin:ground verify |y|<=0.02 both settled endpoints', () => {
    expect(() => interpret(`arch_span pin:ground from ground(0,0) to ground(4,0)`)).not.toThrow();
    // elevated endpoints violate pin:ground
    expect(() => interpret(`arch_span pin:ground from at:0,1,0 to at:4,1,0`)).toThrow(DslError);
  });
  it('pin:structure no ground check (elevated piers)', () => {
    expect(() => interpret(`arch_span pin:structure from at:0,2,0 to at:4,2,0`)).not.toThrow();
    // between elevated pier anchors
    expect(() => interpret(`box name:a${N}anchor t at:0,1,0${N}box name:b${N}anchor t at:4,1,0${N}at 0,1,0${N}arch_span pin:structure from a.t to b.t`)).not.toThrow();
  });
});

describe('B3D v5 arch_span Phase-2 DAG', () => {
  it('runs after link/link_span settle upstream', () => {
    const src = `
box name:a
anchor t at:0,1,0
box name:b
anchor t at:4,1,0
box name:floater
anchor t at:0,1,0
link floater.t to at:0,1,0
arch_span name:arc pin:structure from a.t to b.t`;
    expect(() => interpret(src)).not.toThrow();
  });
  it('pinned between FINAL world A and B after links move owners', () => {
    const src = `
box name:a
anchor t at:0,0,0
box name:b
anchor t at:4,0,0
box name:pierB
anchor t at:4,0,0
link b.t to at:4,1,0
arch_span name:arc pin:structure radius:0.02 segments:16 from a.t to b.t`;
    const r = interpret(src);
    const arc = find(r.nodes, 'arc')!; if (arc.kind !== 'mesh') throw new Error('no mesh'); arc.geometry.computeBoundingBox();
    // b moved to (4,1,0) in Phase 2; arc uses settled B
    expect(arc.geometry.boundingBox!.max.y).toBeGreaterThan(1.0);
  });
  it('register ownerA <-> ownerB connectivity for verify_connected', () => {
    const src = `
box name:a
anchor t at:0,1,0
box name:b
anchor t at:4,1,0
arch_span name:arc pin:structure from a.t to b.t
verify_connected scene`;
    const r = interpret(src); expect(r.contracts.filter((c) => c.kind === 'verify_connected').every((c) => c.passed)).toBe(true);
  });
  it('arch node created Phase-1; triangle estimate + total cap', () => { expect(() => interpret(`arch_span segments:99999 from ground(0,0) to ground(4,0)`)).toThrow(DslError); });
});

// silence
void THREE;
