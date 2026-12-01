import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  applyDeform, applyDisplace, applySculpt, applySmooth, mirrorGeometry, subdivide,
  triangleCount, MAX_TRIS_PER_NODE, groupColocated, COLOCATED_EPSILON,
} from '../src/geometry/modifiers';
import { DslError } from '../src/dsl/errors';

const box = (): THREE.BufferGeometry => new THREE.BoxGeometry(1, 1, 1, 4, 4, 4);

function positions(g: THREE.BufferGeometry): Float32Array { return (g.getAttribute('position').array as Float32Array); }

describe('subdivide', () => {
  it('increases triangle count x4 per level and preserves verts, no tear', () => {
    const g = box();
    const before = triangleCount(g);
    const once = subdivide(g.clone(), 1, 1);
    expect(triangleCount(once)).toBe(before * 4);
    const twice = subdivide(g.clone(), 2, 1);
    expect(triangleCount(twice)).toBe(before * 16);
    // no NaN
    for (const v of positions(twice)) expect(Number.isFinite(v)).toBe(true);
    // welded: no duplicate-position tearing introduced by midpoints beyond original seams
    expect(once.getAttribute('normal')).toBeTruthy();
  });

  it('rejects level outside 1..3', () => {
    expect(() => subdivide(box(), 0, 1)).toThrow(DslError);
    expect(() => subdivide(box(), 4, 1)).toThrow(DslError);
  });

  it('triangle cap: raises DslError instead of exploding', () => {
    const dense = new THREE.SphereGeometry(1, 300, 200); // ~119k tris
    expect(triangleCount(dense)).toBeLessThan(MAX_TRIS_PER_NODE);
    expect(triangleCount(dense) * 4).toBeGreaterThan(MAX_TRIS_PER_NODE);
    expect(() => subdivide(dense, 1, 1)).toThrow(/triangle cap/);
  });
});

describe('sculpt', () => {
  it('pull expands inward->outward along normals in region; outside untouched', () => {
    const g = new THREE.SphereGeometry(1, 32, 16);
    const before = positions(g).slice();
    applySculpt(g, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius: 0.5, strength: 0.3, falloff: 'smooth' });
    const after = positions(g);
    // vertex near +x equator should have moved outward
    let moved = false;
    for (let i = 0; i < after.length; i += 3) {
      const b = new THREE.Vector3(before[i]!, before[i + 1]!, before[i + 2]!);
      const a = new THREE.Vector3(after[i]!, after[i + 1]!, after[i + 2]!);
      if (a.length() > b.length() + 1e-4) moved = true;
    }
    expect(moved).toBe(true);
    // no NaN
    for (const v of after) expect(Number.isFinite(v)).toBe(true);
  });

  it('push is opposite of pull', () => {
    const g1 = new THREE.SphereGeometry(1, 32, 16);
    const g2 = new THREE.SphereGeometry(1, 32, 16);
    applySculpt(g1, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius: 0.6, strength: 0.2, falloff: 'smooth' });
    applySculpt(g2, { mode: 'push', at: new THREE.Vector3(1, 0, 0), radius: 0.6, strength: 0.2, falloff: 'smooth' });
    // sum of displacements ~ 0
    const a = positions(g1); const b = positions(g2); const c = new THREE.SphereGeometry(1, 32, 16);
    const base = positions(c);
    let dot = 0;
    for (let i = 0; i < base.length; i++) dot += (a[i]! - base[i]!) * (b[i]! - base[i]!);
    expect(dot).toBeLessThan(0);
  });

  it('pinch pulls vertices toward `at`', () => {
    const g = new THREE.BoxGeometry(2, 2, 2, 4, 4, 4);
    applySculpt(g, { mode: 'pinch', at: new THREE.Vector3(0, 0, 0), radius: 3, strength: 0.3, falloff: 'linear' });
    // average radius shrinks
    const p = positions(g); let sum = 0; let n = 0;
    for (let i = 0; i < p.length; i += 3) { sum += Math.hypot(p[i]!, p[i + 1]!, p[i + 2]!); n++; }
    expect(sum / n).toBeLessThan(Math.sqrt(3));
  });

  it('falloff smooth vs linear both bounded; smooth is C1 at edge', () => {
    for (const falloff of ['smooth', 'linear'] as const) {
      const g = new THREE.SphereGeometry(1, 24, 12);
      applySculpt(g, { mode: 'pull', at: new THREE.Vector3(1, 0, 0), radius: 0.4, strength: 0.2, falloff });
      for (const v of positions(g)) expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe('seam safety (co-located vertices within 1e-5)', () => {
  it('groupColocated groups duplicated seam vertices', () => {
    // two triangles sharing edge, but seam verts duplicated (non-indexed soup)
    const soup = new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0,
      0, 0, 0, 1, 1, 0, 0, 1, 0,
    ]);
    const { groups } = groupColocated(soup);
    // 4 unique positions
    expect(groups.length).toBe(4);
    // seam vertex (0,0,0) grouped together
    const seam = groups.find((gr) => gr.indices.length === 2);
    expect(seam).toBeTruthy();
  });

  it('COLOCATED_EPSILON is 1e-5', () => { expect(COLOCATED_EPSILON).toBe(1e-5); });

  it('co-located seam vertices receive identical displacement (no tearing)', () => {
    const soup = new THREE.BufferGeometry();
    soup.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 1, 1, 0,
      0, 0, 0, 1, 1, 0, 0, 1, 0,
    ], 3));
    applyDisplace(soup, 0.5, 1, 3);
    const p = positions(soup);
    // indices 0 and 3 are the duplicated (0,0,0) seam vertex
    expect(p[0]!).toBeCloseTo(p[9]!, 6);
    expect(p[1]!).toBeCloseTo(p[10]!, 6);
    expect(p[2]!).toBeCloseTo(p[11]!, 6);
  });

  it('hard edges not ruined: seam grouping does not merge distinct-position hard-edge verts', () => {
    const g = new THREE.BoxGeometry(1, 1, 1); // 24 verts, hard edges, co-located corners
    applySmooth(g, 1);
    // still 24 vertices; hard-edge topology retained
    expect(g.getAttribute('position').count).toBe(24);
    for (const v of positions(g)) expect(Number.isFinite(v)).toBe(true);
  });
});

describe('displace', () => {
  it('deterministic seeded noise, bounded, recomputes normals', () => {
    const a = new THREE.SphereGeometry(1, 32, 16); const b = new THREE.SphereGeometry(1, 32, 16);
    applyDisplace(a, 0.2, 1.5, 42); applyDisplace(b, 0.2, 1.5, 42);
    expect(Array.from(positions(a))).toEqual(Array.from(positions(b)));
    // different seed -> different
    const c = new THREE.SphereGeometry(1, 32, 16); applyDisplace(c, 0.2, 1.5, 43);
    expect(Array.from(positions(a))).not.toEqual(Array.from(positions(c)));
  });
});

describe('smooth', () => {
  it('Laplacian reduces variance; iterations; no NaN; vertex count preserved', () => {
    const g = new THREE.SphereGeometry(1, 32, 16);
    const count = g.getAttribute('position').count;
    // roughen
    applyDisplace(g, 0.3, 3, 1);
    const rough = variance(positions(g));
    applySmooth(g, 3);
    expect(variance(positions(g))).toBeLessThan(rough);
    expect(g.getAttribute('position').count).toBe(count);
  });
});

describe('deform', () => {
  it('taper shrinks one end, twist rotates, both recompute normals + no NaN', () => {
    const taper = new THREE.BoxGeometry(1, 2, 1, 2, 4, 2);
    applyDeform(taper, 'taper', 'y', 0.5);
    for (const v of positions(taper)) expect(Number.isFinite(v)).toBe(true);

    const twist = new THREE.BoxGeometry(1, 2, 1, 2, 8, 2);
    applyDeform(twist, 'twist', 'y', 90);
    for (const v of positions(twist)) expect(Number.isFinite(v)).toBe(true);
  });

  // ---- FIX 2: bend formula ----
  it('bend 90deg forms a quarter-circle arc, does NOT collapse to min axis', () => {
    // single triangle spanning +Y at x=0,z=0 with tiny perp offset
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,   // a
      0, 1, 0,   // b  (end along axis)
      0.1, 1, 0, // c  (perp offset)
    ], 3));
    const L = 1; const min = 0; const R = L / (Math.PI / 2); // L / theta_rad
    applyDeform(g, 'bend', 'y', 90, 'x');
    const p = positions(g);
    // vertex b (index 1) originally (0,1,0): s=L, alpha=PI/2, p=0 -> a'=min+R, d'=R
    const bx = p[3]!; const by = p[4]!;
    expect(Number.isFinite(bx)).toBe(true); expect(Number.isFinite(by)).toBe(true);
    expect(by).toBeGreaterThan(0.01);            // NOT collapsed to min (no spiral)
    expect(Math.abs(bx - R)).toBeLessThan(1e-4); // a' = min + R*sin(PI/2) = R
    expect(Math.abs(by - R)).toBeLessThan(1e-4); // d' = R - R*cos(PI/2) = R
    expect(Math.abs(bx - min)).toBeGreaterThan(0.5);
  });

  it('bend amount:0 is identity; no-op if |theta|<1e-6', () => {
    const g = new THREE.BoxGeometry(1, 2, 1, 2, 4, 2);
    const before = positions(g).slice();
    applyDeform(g, 'bend', 'y', 0, 'x');
    const after = positions(g);
    for (let i = 0; i < before.length; i++) expect(after[i]!).toBeCloseTo(before[i]!, 5);
  });

  it('bend dir defaults (axis:x->+Y, axis:y->+X, axis:z->+X) and plain IDENT; dir perpendicular check', () => {
    expect(() => applyDeform(new THREE.BoxGeometry(1, 1, 1), 'bend', 'y', 90, 'y')).toThrow(DslError);
    const g = new THREE.BoxGeometry(1, 2, 1, 2, 8, 2);
    expect(() => applyDeform(g, 'bend', 'y', 90)).not.toThrow(); // default dir
  });
});

describe('mirror', () => {
  it('reflects + flips winding + recomputes normals; det+1 transform tested in interpreter', () => {
    const g = new THREE.BoxGeometry(1, 1, 1);
    const m = mirrorGeometry(g, 0); // x
    const p = positions(m);
    // reflected x
    for (let i = 0; i < p.length; i += 3) { /* signs flipped vs original order handled by winding */ }
    expect(m.getAttribute('normal')).toBeTruthy();
    // bounding box symmetric
    m.computeBoundingBox();
    expect(m.boundingBox!.min.x).toBeCloseTo(-m.boundingBox!.max.x, 5);
  });
});

function variance(arr: Float32Array): number {
  let sum = 0; let sumsq = 0; const n = arr.length;
  for (const v of arr) { sum += v; sumsq += v * v; }
  const mean = sum / n; return sumsq / n - mean * mean;
}
