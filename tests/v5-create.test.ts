import { describe, it, expect } from 'vitest';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { manifoldReport, type WorldTri } from '../src/geometry/meshQuery';
import { triangleCount } from '../src/geometry/modifiers';
import { worldMatrix } from '../src/dsl/interpreter';
import { MAX_CREATE_VERTS } from '../src/geometry/create';
import { MAX_TRIS_PER_NODE } from '../src/geometry/modifiers';
import { DslError } from '../src/dsl/errors';
import * as THREE from 'three';

function meshes(nodes: SceneNode[], out: SceneNode[] = []): SceneNode[] { for (const n of nodes) { if (n.kind === 'mesh') out.push(n); if (n.kind === 'group') meshes(n.children, out); } return out; }
function totalTris(nodes: SceneNode[]): number { return meshes(nodes).reduce((a, m) => a + (m.kind === 'mesh' ? triangleCount(m.geometry) : 0), 0); }
function find(nodes: SceneNode[], name: string): SceneNode | undefined { for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } } return undefined; }
function manifoldOk(src: string, name: string): boolean { const r = interpret(src); const m = find(r.nodes, name); if (!m || m.kind !== 'mesh') return false; return manifoldReport(m, worldMatrix(m)).ok; }
function contractPass(src: string, kind: string): boolean { return interpret(src).contracts.filter((c) => c.kind === kind).every((c) => c.passed) && interpret(src).contracts.some((c) => c.kind === kind); }
const N = '\n';

describe('B3D v5 create mesh (raw topology)', () => {
  const tet = `create mesh name:t {${N}
    let a = vert(0,0,0)${N}let b = vert(1,0,0)${N}let c = vert(0,1,0)${N}let d = vert(0,0,1)${N}
    tri a,b,c${N}tri a,d,c${N}tri a,b,d${N}tri b,c,d${N}}`;
  it('emits standard mesh SceneNode', () => { const n = find(interpretSource(tet), 't')!; expect(n.kind).toBe('mesh'); });
  it('vert returns 0-based int index; usable as expression or statement', () => {
    const src = `create mesh name:t { let v0: int = vert(0,0,0)${N}vert(1,0,0)${N}vert(0,1,0)${N}vert(0,0,1)${N}tri v0,1,2${N}tri v0,3,1${N}tri v0,2,3${N}tri 1,2,3 }`;
    expect(totalTris(interpretSource(src))).toBe(4);
  });
  it('vert(vec3)', () => { expect(totalTris(interpretSource(`create mesh name:t { let a=vert(vec3(0,0,0))${N}vert(vec3(1,0,0))${N}vert(vec3(0,1,0))${N}vert(vec3(0,0,1))${N}tri 0,1,2${N}tri 0,3,1${N}tri 0,2,3${N}tri 1,2,3 }`))).toBe(4); });
  it('quad -> two triangles', () => {
    const src = `create mesh name:q { vert(0,0,0)${N}vert(1,0,0)${N}vert(1,1,0)${N}vert(0,1,0)${N}quad 0,1,2,3 }`;
    expect(totalTris(interpretSource(src))).toBe(2);
  });
  it('let/if/for/push inside', () => {
    const src = `create mesh name:m { let pts: list = []${N}for i in 0..3 { push pts i }${N}if 1 == 1 { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,2 } }`;
    expect(totalTris(interpretSource(src))).toBe(1);
  });
  it('tri index out of range -> DslError', () => { expect(() => interpretSource(`create mesh { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,5 }`)).toThrow(DslError); });
  it('non-integer index -> DslError', () => { expect(() => interpretSource(`create mesh { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,1.5 }`)).toThrow(DslError); });
  it('distinct indices per triangle -> DslError', () => { expect(() => interpretSource(`create mesh { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,1 }`)).toThrow(DslError); });
  it('quad distinct -> DslError', () => { expect(() => interpretSource(`create mesh { vert(0,0,0) vert(1,0,0) vert(0,1,0) vert(0,1,1) quad 0,1,1,3 }`)).toThrow(DslError); });
  it('verify_manifold works on closed create mesh', () => {
    const src = `create mesh name:t { vert(0,0,0) vert(1,0,0) vert(0,1,0) vert(0,0,1) tri 0,2,1 tri 0,1,3 tri 0,3,2 tri 1,2,3 }${N}verify_manifold t`;
    expect(contractPass(src, 'verify_manifold')).toBe(true);
  });
  it('all modifiers work on create mesh', () => {
    const base = `create mesh name:t { vert(0,0,0) vert(1,0,0) vert(0,1,0) vert(0,0,1) tri 0,2,1 tri 0,1,3 tri 0,3,2 tri 1,2,3 }`;
    expect(() => interpretSource(base + N + `subdivide level:1`)).not.toThrow();
    expect(() => interpretSource(base + N + `sculpt mode:pull at:0.3,0.3,0.3 radius:1 strength:0.1`)).not.toThrow();
    expect(() => interpretSource(base + N + `displace strength:0.05 scale:1 seed:1`)).not.toThrow();
    expect(() => interpretSource(base + N + `deform type:twist axis:y amount:30`)).not.toThrow();
    expect(() => interpretSource(base + N + `smooth iterations:1`)).not.toThrow();
    expect(() => interpretSource(base + N + `at 1,0,0`)).not.toThrow();
    expect(() => interpretSource(base + N + `rot 0,45,0`)).not.toThrow();
    expect(() => interpretSource(base + N + `scale 2`)).not.toThrow();
    expect(() => interpretSource(base + N + `mirror x`)).not.toThrow();
    expect(() => interpretSource(base + N + `array count:2 offset:3,0,0`)).not.toThrow();
    expect(() => interpretSource(base + N + `radial count:4 axis:y`)).not.toThrow();
    expect(() => interpretSource(base + N + `anchor t at:0,0,0`)).not.toThrow();
    expect(() => interpretSource(base + N + `anchor t at:0,0,0${N}link t.t to at:5,0,0`)).not.toThrow();
  });
  it('inline material + name', () => { expect(find(interpretSource(`create mesh name:zz color:#ff0000 opacity:0.5 { vert(0,0,0) vert(1,0,0) vert(0,1,0) tri 0,1,2 }`), 'zz')!.name).toBe('zz'); });
});

describe('B3D v5 create surface (parametric formula)', () => {
  it('iu/iv/u/v bound; u=iu/uSegs v=iv/vSegs', () => {
    const src = `create surface uSegs:2 vSegs:2 name:s { return vec3(u, v, iu + iv) }`;
    expect(totalTris(interpretSource(src))).toBeGreaterThan(0);
  });
  it('end with return vec3Expr or point vec3Expr', () => {
    expect(() => interpretSource(`create surface uSegs:4 vSegs:4 name:s { return vec3(u,v,0) }`)).not.toThrow();
    expect(() => interpretSource(`create surface uSegs:4 vSegs:4 name:s { point vec3(u,v,0) }`)).not.toThrow();
  });
  it('let/if/fn inside', () => { expect(() => interpretSource(`fn r(t:float):float { return t }${N}create surface uSegs:4 vSegs:4 name:s { let a=u*360 if v>0.5 { return vec3(cos(a)*r(v),v,sin(a)*r(v)) } return vec3(u,v,0) }`)).not.toThrow(); });
  it('closed solid of revolution passes verify_manifold (winding V>0, watertight)', () => {
    const src = `create surface uSegs:32 vSegs:8 uClosed:true capStart:true capEnd:true name:c { let a=u*360 return vec3(cos(a), v*2-1, sin(a)) }${N}verify_manifold c`;
    expect(manifoldOk(src, 'c')).toBe(true);
    expect(contractPass(src, 'verify_manifold')).toBe(true);
  });
  it('uClosed shares position-welded seam (no seam cracks)', () => {
    const src = `create surface uSegs:16 vSegs:4 uClosed:true capStart:true capEnd:true name:c { let a=u*360 return vec3(cos(a), v, sin(a)) }`;
    expect(manifoldOk(src, 'c')).toBe(true);
  });
  it('capStart/capEnd centroid caps watertight', () => {
    const noCap = `create surface uSegs:16 vSegs:4 uClosed:true name:c { let a=u*360 return vec3(cos(a), v, sin(a)) }`;
    const cap = `create surface uSegs:16 vSegs:4 uClosed:true capStart:true capEnd:true name:c { let a=u*360 return vec3(cos(a), v, sin(a)) }`;
    expect(manifoldOk(cap, 'c')).toBe(true);
    expect(manifoldOk(noCap, 'c')).toBe(false);
  });
  it('vClosed wraps', () => { expect(() => interpretSource(`create surface uSegs:8 vSegs:8 uClosed:true vClosed:true name:s { let a=u*360 let b=v*360 return vec3(cos(a)*cos(b), sin(b), sin(a)*cos(b)) }`)).not.toThrow(); });
  it('positive signed volume V>0', () => { const n = find(interpretSource(`create surface uSegs:16 vSegs:8 uClosed:true capStart:true capEnd:true name:c { let a=u*360 return vec3(cos(a), v*2-1, sin(a)) }`), 'c')!; expect(manifoldReport(n, worldMatrix(n)).signedVolume).toBeGreaterThan(0); });
  it('zero-radius pole ring skips collapsed zero-area triangles cleanly', () => {
    // sphere-like pole at v=1
    const src = `create surface uSegs:24 vSegs:12 uClosed:true name:s { let a=u*360 let ph=(v-0.5)*180 return vec3(cos(a)*cos(ph), sin(ph), sin(a)*cos(ph)) }`;
    expect(manifoldOk(src, 's')).toBe(true);
  });
  it('rejects non-vec3 return', () => { expect(() => interpretSource(`create surface uSegs:4 vSegs:4 { return 1 }`)).toThrow(DslError); });
  it('uSegs/vSegs integer >=1', () => { expect(() => interpretSource(`create surface uSegs:0 vSegs:4 { return vec3(0,0,0) }`)).toThrow(DslError); });
  it('all modifiers work', () => { expect(() => interpretSource(`create surface uSegs:16 vSegs:8 uClosed:true capStart:true capEnd:true name:s { let a=u*360 return vec3(cos(a),v,sin(a)) }${N}subdivide level:1`)).not.toThrow(); });
  it('inline material + name + mat', () => { expect(find(interpretSource(`create surface uSegs:4 vSegs:4 name:zz material:default { return vec3(u,v,0) }`), 'zz')!.name).toBe('zz'); });
});

describe('B3D v5 create loft (variable-section sweep)', () => {
  const ring = (y: number, r: number): string => `ring [vec3(${r},${y},0), vec3(0,${y},${r}), vec3(0 - ${r},${y},0), vec3(0,${y},0 - ${r})]`;
  it('ring listOfVec3; >=3 points; match first count; consecutive rings stitched', () => {
    const src = `create loft capStart:true capEnd:true name:l { ${ring(0, 1)} ${ring(1, 1)} ${ring(2, 1)} }`;
    expect(manifoldOk(src + N + `verify_manifold l`, 'l')).toBe(true);
  });
  it('capStart/capEnd', () => { expect(manifoldOk(`create loft capStart:true capEnd:true name:l { ${ring(0, 1)} ${ring(1, 1)} }`, 'l')).toBe(true); });
  it('uClosed', () => { expect(() => interpretSource(`create loft uClosed:true name:l { ${ring(0, 1)} ${ring(1, 1)} }`)).not.toThrow(); });
  it('ring with <3 points -> DslError', () => { expect(() => interpretSource(`create loft { ring [vec3(0,0,0),vec3(1,0,0)] ring [vec3(0,1,0),vec3(1,1,0)] }`)).toThrow(DslError); });
  it('ring count mismatch -> DslError', () => { expect(() => interpretSource(`create loft { ring [vec3(0,0,0),vec3(1,0,0),vec3(0,0,1)] ring [vec3(0,1,0),vec3(1,1,0),vec3(0,1,1),vec3(1,1,1)] }`)).toThrow(DslError); });
  it('needs >=2 rings', () => { expect(() => interpretSource(`create loft { ${ring(0, 1)} }`)).toThrow(DslError); });
  it('let/if/for inside', () => { expect(() => interpretSource(`create loft name:l { for i in 0..3 { ring [vec3(1,i,0),vec3(0,i,1),vec3(-1,i,0),vec3(0,i,-1)] } }`)).not.toThrow(); });
  it('built rings via list/push/vec3', () => {
    const src = `fn ringpts(y:float, r:float): list { let pts:list=[] for i in 0..3 { let a=i*90 push pts vec3(cos(a)*r,y,sin(a)*r) } return pts }${N}create loft capStart:true capEnd:true name:l { ring ringpts(0,1) ring ringpts(1,1) }`;
    expect(manifoldOk(src, 'l')).toBe(true);
  });
  it('all modifiers work', () => { expect(() => interpretSource(`create loft capStart:true capEnd:true name:l { ${ring(0, 1)} ${ring(1, 1)} }${N}subdivide level:1`)).not.toThrow(); });
});

describe('B3D v5 safety caps (before allocation)', () => {
  it('MAX_CREATE_VERTS=100000', () => { expect(MAX_CREATE_VERTS).toBe(100_000); expect(() => interpretSource(`create surface uSegs:400 vSegs:400 name:s { return vec3(u,v,0) }`)).toThrow(DslError); });
  it('MAX_TRIS_PER_NODE=150000', () => { expect(MAX_TRIS_PER_NODE).toBe(150_000); expect(() => interpretSource(`create surface uSegs:300 vSegs:300 name:s { return vec3(u,v,0) }`)).toThrow(DslError); });
  it('MAX_TOTAL_TRIS=300000', () => { expect(() => interpretSource(`create surface uSegs:250 vSegs:250 name:a { return vec3(u,v,0) }${N}create surface uSegs:250 vSegs:250 name:b { return vec3(u,v,1) }${N}create surface uSegs:250 vSegs:250 name:c { return vec3(u,v,2) }`)).toThrow(DslError); });
  it('create mesh vert cap', () => { expect(() => interpretSource(`create mesh { for i in 0..10000 { vert(i,0,0) } tri 0,1,2 }`)).toThrow(DslError); });
});

// silence unused
void (null as unknown as WorldTri);
void THREE;
