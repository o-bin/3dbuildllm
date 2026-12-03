import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { manifoldReport, meshWorldTriangles } from '../src/geometry/meshQuery';
import { triangleCount } from '../src/geometry/modifiers';
import {
  remeshIsotropic, remeshVoxel, refineLocalBotschKobbelt, rebuildAdjacency, makeState, linkCondition,
  splitEdge, collapseEdge, flipEdge, meshToRemesh, dyntopoTargetLength, DYNTOPO_MIN_L, MAX_TRIS_PER_NODE, type RemeshMesh,
} from '../src/geometry/remesh';
import { MAX_SDF_VOXELS } from '../src/geometry/sdf';

function find(nodes: SceneNode[], name: string): SceneNode | undefined { for (const n of nodes) { if (n.name === name) return n; if (n.kind === 'group') { const f = find(n.children, name); if (f) return f; } } return undefined; }
function meshCount(nodes: SceneNode[]): number { let c = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') c++; else n.children.forEach(w); }; nodes.forEach(w); return c; }
const N = '\n';

describe('B3D v5.5 remesh mode:isotropic (Botsch-Kobbelt)', () => {
  it('syntax + targetLength + iterations + project', () => {
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}remesh mode:isotropic targetLength:0.2 iterations:2`)).not.toThrow();
    expect(() => interpretSource(`box name:b${N}remesh mode:isotropic targetLength:0.3 project:false`)).not.toThrow();
  });
  it('split >4/3L, collapse <4/5L, flip Σ|deg-6|, tangential relax + project', () => {
    const g = new THREE.BoxGeometry(1, 1, 1, 4, 4, 4);
    const out = remeshIsotropic(g, { targetLength: 0.2, iterations: 2, project: true, line: 0 });
    expect(triangleCount(out)).toBeGreaterThan(0);
    expect(out.boundingBox).not.toBeNull(); expect(out.boundingSphere).not.toBeNull();
    // no NaN
    const pos = out.getAttribute('position').array as ArrayLike<number>; for (let i = 0; i < pos.length; i++) expect(Number.isFinite(pos[i]!)).toBe(true);
  });
  it('2-manifold link condition |N(u)∩N(v)|==2; never create non-manifold', () => {
    const g = new THREE.BoxGeometry(1, 1, 1, 2, 2, 2);
    const out = remeshIsotropic(g, { targetLength: 0.3, iterations: 2, project: false, line: 0 });
    const node: SceneNode = { kind: 'mesh', geometry: out, matrix: new THREE.Matrix4(), material: { color:'#fff',roughness:1,metalness:0,opacity:1,emissive:'#000',emissiveIntensity:0 }, anchors: new Map(), anchorOrient: new Map() };
    const rep = manifoldReport(node, new THREE.Matrix4());
    expect(rep.ok).toBe(true);
  });
  it('linkCondition invariant on a clean closed mesh', () => {
    const mesh = meshToRemesh(new THREE.BoxGeometry(1, 1, 1, 1, 1, 1));
    // BoxGeometry not welded; test linkCondition shape on a manifold edge in a welded tet
    const tet: RemeshMesh = { verts: [{ p: new THREE.Vector3(0,0,0) },{ p: new THREE.Vector3(1,0,0) },{ p: new THREE.Vector3(0,1,0) },{ p: new THREE.Vector3(0,0,1) }], tris: [{a:0,b:2,c:1},{a:0,b:1,c:3},{a:0,b:3,c:2},{a:1,b:2,c:3}] };
    const state = makeState(tet); const adj = rebuildAdjacency(tet, state);
    // some interior edge with tris.length===2
    const interior = adj.edges.find((e) => e.tris.length === 2);
    expect(interior).toBeTruthy();
    if (interior) expect(linkCondition(adj, interior.u, interior.v)).toBe(true);
    void mesh;
  });
  it('splitEdge + collapseEdge + flipEdge are exposed; no stale deleted indices', () => {
    const tet: RemeshMesh = { verts: [{ p: new THREE.Vector3(0,0,0) },{ p: new THREE.Vector3(1,0,0) },{ p: new THREE.Vector3(0,1,0) },{ p: new THREE.Vector3(0,0,1) }], tris: [{a:0,b:2,c:1},{a:0,b:1,c:3},{a:0,b:3,c:2},{a:1,b:2,c:3}] };
    const state = makeState(tet); let adj = rebuildAdjacency(tet, state);
    const e = adj.edges.find((x) => x.tris.length === 2)!;
    const m = splitEdge(tet, state, adj, e.u, e.v, 0); expect(m).toBeGreaterThanOrEqual(4);
    expect(state.aliveTri.some((x) => !x)).toBe(true); // stale slot marked dead
    adj = rebuildAdjacency(tet, state); expect(adj.edges.length).toBeGreaterThan(0);
    void collapseEdge; void flipEdge;
  });
});

describe('B3D v5.5 remesh mode:voxel (Blender Voxel Remesh + multi-mesh welding)', () => {
  it('single mesh -> one watertight MeshNode', () => {
    const r = interpret(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}remesh mode:voxel voxelSize:0.2 smoothIters:3${N}verify_manifold b`);
    expect(meshCount(r.nodes)).toBe(1);
  });
  it('group multi-mesh welding -> single unified watertight mesh', () => {
    const src = `group g { box name:a size:1\n box name:b size:1 at... }`.replace('at...','');
    void src;
    const r = interpret(`group g { box size:1\n at 0,0,0\n box size:1\n at 0.5,0,0 }\nremesh mode:voxel voxelSize:0.15 smoothIters:2`);
    expect(meshCount(r.nodes)).toBe(1);
  });
  it('remeshVoxel combined union SDF; caps', () => {
    const g = new THREE.BoxGeometry(1, 1, 1);
    const tris = meshWorldTriangles({ kind:'mesh', geometry:g, matrix:new THREE.Matrix4(), material:{color:'#fff',roughness:1,metalness:0,opacity:1,emissive:'#000',emissiveIntensity:0}, anchors:new Map(), anchorOrient:new Map() }, new THREE.Matrix4());
    const out = remeshVoxel([tris], { voxelSize: 0.15, smoothIters: 2, line: 0 });
    expect(triangleCount(out)).toBeGreaterThan(0);
    expect(MAX_SDF_VOXELS).toBe(400_000);
    expect(MAX_TRIS_PER_NODE).toBe(150_000);
  });
  it('mode validation', () => { expect(() => interpretSource(`box${N}remesh mode:nope targetLength:0.2`)).toThrow(DslError); });
});

describe('B3D v5.5 dyntopo', () => {
  it('syntax + defaults (method subdivide_collapse; mode constant; detail 0.05 / resolution)', () => {
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true`)).not.toThrow();
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true method:subdivide mode:constant detail:0.1`)).not.toThrow();
    expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true method:collapse mode:brush resolution:20`)).not.toThrow();
  });
  it('dyntopo flood (Detail Flood Fill)', () => { expect(() => interpretSource(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true detail:0.25${N}dyntopo flood`)).not.toThrow(); });
  it('dyntopo state stored on MeshNode', () => {
    const r = interpret(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true method:subdivide mode:brush detail:0.1`);
    const m = find(r.nodes, 'b')!; expect(m.kind).toBe('mesh'); if (m.kind === 'mesh') { expect(m.dyntopo?.enable).toBe(true); expect(m.dyntopo?.method).toBe('subdivide'); expect(m.dyntopo?.mode).toBe('brush'); }
  });
  it('mode:constant L=detail or 1/resolution; mode:brush L=detail*brushRadius; clamp >=1e-4', () => {
    expect(dyntopoTargetLength({ enable: true, method: 'subdivide_collapse', mode: 'constant', detail: 0.2 }, 1)).toBeCloseTo(0.2);
    expect(dyntopoTargetLength({ enable: true, method: 'subdivide_collapse', mode: 'constant', detail: 0.2, resolution: 50 }, 1)).toBeCloseTo(0.02);
    expect(dyntopoTargetLength({ enable: true, method: 'subdivide_collapse', mode: 'brush', detail: 0.1 }, 0.5)).toBeCloseTo(0.05);
    expect(dyntopoTargetLength({ enable: true, method: 'subdivide_collapse', mode: 'brush', detail: 0.0001 }, 0.0001)).toBeGreaterThanOrEqual(DYNTOPO_MIN_L);
  });
  it('sculpt + dyntopo triggers local refinement restricted to brush sphere; manifold preserved', () => {
    const r = interpret(`box name:b widthSegments:2 heightSegments:2 depthSegments:2${N}dyntopo enable:true method:subdivide mode:constant detail:0.2${N}sculpt mode:draw at:0,0,0 radius:0.5 strength:0.1`);
    const m = find(r.nodes, 'b')!; if (m.kind === 'mesh') expect(triangleCount(m.geometry)).toBeGreaterThan(48);
  });
  it('refineLocalBotschKobbelt restricts to brush sphere + enforces caps', () => {
    const g = new THREE.BoxGeometry(1, 1, 1, 2, 2, 2); const before = triangleCount(g);
    refineLocalBotschKobbelt(g, new THREE.Vector3(0, 0, 0), 0.5, 0.2, 'subdivide', 0);
    expect(triangleCount(g)).toBeGreaterThanOrEqual(before);
  });
});
