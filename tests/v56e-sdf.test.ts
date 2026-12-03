import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';
import { manifoldReport } from '../src/geometry/meshQuery';
import { triangleCount } from '../src/geometry/modifiers';
import type { Tri } from '../src/geometry/create';
import {
  MAX_SDF_VOXELS, SDF_AUTO_VOXEL_BUDGET,
  sdfAABB, sdfEval, sdfTotalSmoothMargin, sdfMinFeatureRadius, sdfHasPlane,
  extractSurfaceNets, extractSurfaceNetsWithReport, computeGridDims,
  orientComponentsOutward, reorientOutwardGeometry, signedVolume,
  type SdfNode, type SdfAABB, type V3,
} from '../src/geometry/sdf';

const ZERO_MAT = (): THREE.Matrix4 => new THREE.Matrix4();

function meshNode(g: THREE.BufferGeometry): SceneNode {
  return {
    kind: 'mesh', geometry: g, matrix: ZERO_MAT(),
    material: { color: '#fff', roughness: 1, metalness: 0, opacity: 1, emissive: '#000', emissiveIntensity: 0 },
    anchors: new Map(), anchorOrient: new Map(),
  };
}

function assertFinitePositions(g: THREE.BufferGeometry): void {
  const arr = g.getAttribute('position').array as ArrayLike<number>;
  expect(arr.length).toBeGreaterThan(0);
  for (let i = 0; i < arr.length; i++) expect(Number.isFinite(arr[i]!)).toBe(true);
}

function minTriAreaSq(g: THREE.BufferGeometry): number {
  const pos = g.getAttribute('position');
  const idx = g.getIndex();
  if (!idx) return 0;
  let best = Infinity;
  for (let i = 0; i + 2 < idx.count; i += 3) {
    const ia = idx.getX(i); const ib = idx.getX(i + 1); const ic = idx.getX(i + 2);
    const ax = pos.getX(ia); const ay = pos.getY(ia); const az = pos.getZ(ia);
    const ux = pos.getX(ib) - ax; const uy = pos.getY(ib) - ay; const uz = pos.getZ(ib) - az;
    const vx = pos.getX(ic) - ax; const vy = pos.getY(ic) - ay; const vz = pos.getZ(ic) - az;
    const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
    const a = (nx * nx + ny * ny + nz * nz) / 4;
    if (a < best) best = a;
  }
  return best;
}

function tetTris(offset: number): Tri[] {
  const a = offset; const b = offset + 1; const c = offset + 2; const d = offset + 3;
  return [
    { a, b: c, c: b }, { a, b, c: d }, { a, b: d, c }, { a: b, b: c, c: d },
  ];
}
function tetPositions(offset: number): number[] {
  return [
    0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1,
  ].map((v, i) => (i % 3 === 0 ? v + offset : v));
}
function flipAll(tris: Tri[]): void { for (const t of tris) { const tmp = t.b; t.b = t.c; t.c = tmp; } }

describe('B3D v5.6e resolution:auto parsing', () => {
  it('accepts resolution:auto for create sdf and keeps numeric resolution/voxelSize', () => {
    expect(() => interpretSource('create sdf name:s resolution:auto { sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s resolution:12 { sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s voxelSize:0.2 { sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
    expect(() => interpretSource('create sdf name:s resolution:auto voxelSize:0.3 { sd_sphere center:0,0,0 radius:1 }')).not.toThrow();
  });

  it('resolution:auto builds an elongated box under the safe budget', () => {
    const src = 'create sdf name:rod resolution:auto { sd_box center:0,0,0 size:5,0.05,0.05 }';
    const r = interpret(src);
    const m = r.nodes[0]!;
    expect(m.kind).toBe('mesh');
    if (m.kind === 'mesh') {
      expect(triangleCount(m.geometry)).toBeGreaterThan(0);
      assertFinitePositions(m.geometry);
    }
  });

  it('explicit oversized voxelSize still throws MAX_SDF_VOXELS', () => {
    const src = 'create sdf name:s bounds:-10,-10,-10,10,10,10 voxelSize:0.001 { sd_sphere center:0,0,0 radius:1 }';
    try {
      interpretSource(src);
      expect.unreachable('expected DslError');
    } catch (e) {
      expect(e).toBeInstanceOf(DslError);
      expect((e as DslError).message).toMatch(/MAX_SDF_VOXELS/);
    }
  });
});

describe('B3D v5.6e Newton projection stability', () => {
  const sphereField = (k: number) => (p: V3): number => k * ((p[0] * p[0] + p[1] * p[1] + p[2] * p[2]) - 1);
  const bounds: SdfAABB = { min: [-1, -1, -1], max: [1, 1, 1] };

  it('aborts projection when |grad| < 1e-3 and stays finite/manifold', () => {
    const g = extractSurfaceNets(sphereField(1e-4), bounds, { voxelSize: 0.2, padding: 0.5, smoothIters: 0 }, 0);
    assertFinitePositions(g);
    const pos = g.getAttribute('position').array as ArrayLike<number>;
    for (let i = 0; i < pos.length; i += 3) {
      expect(pos[i]!).toBeGreaterThanOrEqual(-1.5 - 1e-9);
      expect(pos[i]!).toBeLessThanOrEqual(1.5 + 1e-9);
    }
    expect(manifoldReport(meshNode(g), new THREE.Matrix4()).ok).toBe(true);
  });

  it('runs Newton on a weak-gradient field while keeping vertices finite, in-bounds and manifold', () => {
    const g = extractSurfaceNets(sphereField(5e-3), bounds, { voxelSize: 0.2, padding: 0.5, smoothIters: 0 }, 0);
    assertFinitePositions(g);
    const pos = g.getAttribute('position').array as ArrayLike<number>;
    for (let i = 0; i < pos.length; i += 3) {
      expect(pos[i]!).toBeGreaterThanOrEqual(-1.5 - 1e-9);
      expect(pos[i]!).toBeLessThanOrEqual(1.5 + 1e-9);
      expect(pos[i + 1]!).toBeGreaterThanOrEqual(-1.5 - 1e-9);
      expect(pos[i + 1]!).toBeLessThanOrEqual(1.5 + 1e-9);
      expect(pos[i + 2]!).toBeGreaterThanOrEqual(-1.5 - 1e-9);
      expect(pos[i + 2]!).toBeLessThanOrEqual(1.5 + 1e-9);
    }
    expect(manifoldReport(meshNode(g), new THREE.Matrix4()).ok).toBe(true);
  });
});

describe('B3D v5.6e boundary clipping repair', () => {
  it('detects all clipped faces, seals them, and still produces a manifold shell', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };
    const tight: SdfAABB = { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] };
    const report = extractSurfaceNetsWithReport((p) => sdfEval(sphere, p), tight, { voxelSize: 0.2, padding: 0, smoothIters: 0 }, 0);
    expect(report.clippedFaces).toEqual(['-X', '+X', '-Y', '+Y', '-Z', '+Z']);
    expect(report.componentCount).toBeGreaterThanOrEqual(1);
    assertFinitePositions(report.geometry);
    expect(manifoldReport(meshNode(report.geometry), new THREE.Matrix4()).ok).toBe(true);
  });

  it('reports no clipped faces for a fully contained shape', () => {
    const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 0.5 };
    const report = extractSurfaceNetsWithReport((p) => sdfEval(sphere, p), sdfAABB(sphere), { voxelSize: 0.1, padding: 0.5, smoothIters: 0 }, 0);
    expect(report.clippedFaces).toEqual([]);
  });
});

describe('B3D v5.6e quad diagonal degeneracy fallback', () => {
  it('keeps subtract output manifold with no zero-area triangles', () => {
    const root: SdfNode = {
      op: 'subtract', k: 0.02, children: [
        { op: 'sphere', center: [0, 0, 0], radius: 1 },
        { op: 'sphere', center: [0, 0, 0], radius: 0.5 },
      ],
    };
    const report = extractSurfaceNetsWithReport((p) => sdfEval(root, p), sdfAABB(root), { voxelSize: 0.09, smoothIters: 0, padding: 0.3 }, 0);
    expect(minTriAreaSq(report.geometry)).toBeGreaterThan(1e-16);
    expect(manifoldReport(meshNode(report.geometry), new THREE.Matrix4()).ok).toBe(true);
  });
});

describe('B3D v5.6e per-component orientation', () => {
  it('orients two edge-disjoint tetrahedra outward and returns component count 2', () => {
    const pos = [...tetPositions(0), ...tetPositions(5)];
    const tris = [...tetTris(0), ...tetTris(4)];
    flipAll(tris.slice(4));
    const count = orientComponentsOutward(pos, tris);
    expect(count).toBe(2);
    expect(signedVolume(pos, tris.slice(0, 4))).toBeGreaterThan(0);
    expect(signedVolume(pos, tris.slice(4))).toBeGreaterThan(0);
  });

  it('reorientOutwardGeometry fixes each island separately', () => {
    const pos = [...tetPositions(0), ...tetPositions(5)];
    const tris = [...tetTris(0), ...tetTris(4)];
    flipAll(tris.slice(4));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const idx: number[] = [];
    for (const t of tris) idx.push(t.a, t.b, t.c);
    g.setIndex(idx);
    reorientOutwardGeometry(g);
    assertFinitePositions(g);
    const gPos = g.getAttribute('position').array as ArrayLike<number>;
    const gIdx = g.getIndex()!;
    const out: Tri[] = [];
    for (let i = 0; i + 2 < gIdx.count; i += 3) out.push({ a: gIdx.getX(i), b: gIdx.getX(i + 1), c: gIdx.getX(i + 2) });
    expect(signedVolume(gPos, out.slice(0, 4))).toBeGreaterThan(0);
    expect(signedVolume(gPos, out.slice(4))).toBeGreaterThan(0);
  });

  it('detects two disconnected SDF islands in the report', () => {
    const root: SdfNode = {
      op: 'union', k: 0, children: [
        { op: 'sphere', center: [-1, 0, 0], radius: 0.35 },
        { op: 'sphere', center: [1, 0, 0], radius: 0.35 },
      ],
    };
    const report = extractSurfaceNetsWithReport((p) => sdfEval(root, p), sdfAABB(root), { resolution: 32, smoothIters: 0 }, 0);
    expect(report.componentCount).toBe(2);
  });
});

describe('B3D v5.6e sdfAABB intersect', () => {
  const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };
  const plane: SdfNode = { op: 'plane', point: [0, 0, 0], normal: [0, 1, 0] };
  const box: SdfNode = { op: 'box', center: [0, 0, 0], size: [10, 10, 10], round: 0 };

  it('plane + sphere intersect returns the sphere bounds instead of null', () => {
    const b = sdfAABB({ op: 'intersect', k: 0, children: [plane, sphere] });
    expect(b).not.toBeNull();
    expect(b!.min[0]).toBeCloseTo(-1); expect(b!.max[0]).toBeCloseTo(1);
    expect(b!.min[1]).toBeCloseTo(-1); expect(b!.max[1]).toBeCloseTo(1);
    expect(b!.min[2]).toBeCloseTo(-1); expect(b!.max[2]).toBeCloseTo(1);
  });

  it('large box + small sphere shrinks to the sphere bounds', () => {
    const small: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 0.5 };
    const b = sdfAABB({ op: 'intersect', k: 0, children: [box, small] });
    expect(b).not.toBeNull();
    expect(b!.min[0]).toBeCloseTo(-0.5); expect(b!.max[0]).toBeCloseTo(0.5);
  });

  it('nested intersections stay intersection-bounded; disjoint intersection is null', () => {
    const small: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 0.5 };
    const nested: SdfNode = {
      op: 'intersect', k: 0, children: [
        { op: 'intersect', k: 0, children: [box, small] },
        { op: 'box', center: [0, 0, 0], size: [0.2, 0.2, 0.2], round: 0 },
      ],
    };
    const b = sdfAABB(nested);
    expect(b).not.toBeNull();
    expect(b!.min[0]).toBeCloseTo(-0.2); expect(b!.max[0]).toBeCloseTo(0.2);
    const disjoint: SdfNode = {
      op: 'intersect', k: 0, children: [
        { op: 'sphere', center: [-10, 0, 0], radius: 0.5 },
        { op: 'sphere', center: [10, 0, 0], radius: 0.5 },
      ],
    };
    expect(sdfAABB(disjoint)).toBeNull();
  });

  it('plane + sphere sdf_intersect builds via DSL without explicit bounds', () => {
    const src = 'create sdf name:s resolution:20 smoothIters:0 { sdf_intersect { sd_plane point:0,0,0 normal:0,1,0 sd_sphere center:0,0,0 radius:1 } }';
    expect(() => interpretSource(src)).not.toThrow();
  });
});

describe('B3D v5.6e smooth margin, feature radius and plane detection', () => {
  const sphere: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };

  it('sdfTotalSmoothMargin accumulates nested levels and scales transforms', () => {
    const nested: SdfNode = {
      op: 'union', k: 0.1, children: [
        { op: 'union', k: 0.2, children: [sphere] },
        { op: 'subtract', k: 0.05, children: [sphere, sphere] },
      ],
    };
    expect(sdfTotalSmoothMargin(nested)).toBeCloseTo(0.3);
    const m = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5);
    const transform: SdfNode = { op: 'transform', m, inv: m.clone().invert(), scaleMin: 0.5, child: { op: 'union', k: 0.4, children: [sphere] } };
    expect(sdfTotalSmoothMargin(transform)).toBeCloseTo(0.2);
    expect(sdfTotalSmoothMargin(sphere)).toBe(0);
  });

  it('sdfMinFeatureRadius picks the smallest positive primitive dimension', () => {
    expect(sdfMinFeatureRadius({ op: 'sphere', center: [0, 0, 0], radius: 2 })).toBe(2);
    expect(sdfMinFeatureRadius({ op: 'ellipsoid', center: [0, 0, 0], radii: [3, 1, 2] })).toBe(1);
    expect(sdfMinFeatureRadius({ op: 'box', center: [0, 0, 0], size: [2, 4, 6], round: 0 })).toBe(2);
    expect(sdfMinFeatureRadius({ op: 'capsule', a: [0, 0, 0], b: [1, 0, 0], radius: 0.5, radiusB: 0.2 })).toBeCloseTo(0.2);
    expect(sdfMinFeatureRadius({ op: 'torus', center: [0, 0, 0], major: 1, minor: 0.1, axis: 'y' })).toBeCloseTo(0.1);
    expect(sdfMinFeatureRadius({ op: 'cone', a: [0, 0, 0], b: [0, 1, 0], rA: 0, rB: 0.3 })).toBeCloseTo(0.3);
    expect(sdfMinFeatureRadius({ op: 'chain', points: [[0, 0, 0], [1, 0, 0]], radii: [0.2, 0.5], smooth: 0 })).toBeCloseTo(0.2);
    expect(sdfMinFeatureRadius({ op: 'plane', point: [0, 0, 0], normal: [0, 1, 0] })).toBeNull();
    expect(sdfMinFeatureRadius({ op: 'union', k: 0, children: [sphere, { op: 'sphere', center: [3, 0, 0], radius: 0.3 }] })).toBeCloseTo(0.3);
    const m = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5);
    expect(sdfMinFeatureRadius({ op: 'transform', m, inv: m.clone().invert(), scaleMin: 0.5, child: sphere })).toBe(0.5);
  });

  it('sdfHasPlane detects planes through nested combinators/transforms', () => {
    const plane: SdfNode = { op: 'plane', point: [0, 0, 0], normal: [0, 1, 0] };
    expect(sdfHasPlane(sphere)).toBe(false);
    expect(sdfHasPlane({ op: 'union', k: 0, children: [sphere, plane] })).toBe(true);
    const m = new THREE.Matrix4();
    expect(sdfHasPlane({ op: 'transform', m, inv: m.clone().invert(), scaleMin: 1, child: plane })).toBe(true);
  });
});

describe('B3D v5.6e resolution:auto grid budget', () => {
  it('computeGridDims is consistent with its own nx*ny*nz', () => {
    const bounds: SdfAABB = { min: [-5, -0.1, -0.1], max: [5, 0.1, 0.1] };
    const d = computeGridDims(bounds, 0.037, undefined, 0.02);
    expect(d.totalSamples).toBe(d.nx * d.ny * d.nz);
    expect(d.nx).toBeGreaterThan(1);
  });

  it('auto picks a voxelSize whose exact grid stays <= 360000 samples', () => {
    const root: SdfNode = { op: 'box', center: [0, 0, 0], size: [5, 0.05, 0.05], round: 0 };
    const bounds = sdfAABB(root)!;
    const opts = { resolutionMode: 'auto' as const, smoothIters: 0 };
    const report = extractSurfaceNetsWithReport((p) => sdfEval(root, p), bounds, opts, 0);
    expect(report.voxelSize).toBeGreaterThan(0);
    const dims = computeGridDims(bounds, report.voxelSize, undefined, 0);
    expect(dims.totalSamples).toBeLessThanOrEqual(SDF_AUTO_VOXEL_BUDGET);
    expect(dims.totalSamples).toBeLessThanOrEqual(MAX_SDF_VOXELS);
    expect(triangleCount(report.geometry)).toBeGreaterThan(0);
  });

  it('auto output is deterministic', () => {
    const root: SdfNode = { op: 'sphere', center: [0, 0, 0], radius: 1 };
    const bounds = sdfAABB(root)!;
    const opts = { resolutionMode: 'auto' as const, smoothIters: 1 };
    const a = extractSurfaceNetsWithReport((p) => sdfEval(root, p), bounds, opts, 0).geometry;
    const b = extractSurfaceNetsWithReport((p) => sdfEval(root, p), bounds, opts, 0).geometry;
    const pa = a.getAttribute('position').array as ArrayLike<number>;
    const pb = b.getAttribute('position').array as ArrayLike<number>;
    expect(pa.length).toBe(pb.length);
    for (let i = 0; i < pa.length; i++) expect(pa[i]).toBe(pb[i]);
    expect(a.getIndex()!.count).toBe(b.getIndex()!.count);
  });
});
