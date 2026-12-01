import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpret, interpretSource, MAX_TRIS_PER_NODE, MAX_TOTAL_TRIS, type SceneNode } from '../src/dsl/interpreter';
import { triangleCount } from '../src/geometry/modifiers';
import { DslError } from '../src/dsl/errors';

function firstMesh(nodes: SceneNode[]): THREE.BufferGeometry {
  let g: THREE.BufferGeometry | undefined;
  const walk = (n: SceneNode): void => { if (n.kind === 'mesh' && !g) g = n.geometry; else if (n.kind === 'group') n.children.forEach(walk); };
  nodes.forEach(walk); return g!;
}
function countMeshes(nodes: SceneNode[]): number { let c = 0; const w = (n: SceneNode): void => { if (n.kind === 'mesh') c++; else n.children.forEach(w); }; nodes.forEach(w); return c; }

describe('B3D v3 tube: basic', () => {
  it('simple tube builds a standard mesh (CatmullRomCurve3 + TubeGeometry)', () => {
    const nodes = interpretSource('tube { point 0,0,0 point 1,0,0 point 1,1,0 }');
    expect(nodes.length).toBe(1);
    expect(nodes[0]!.kind).toBe('mesh');
    const g = firstMesh(nodes);
    expect(g).toBeInstanceOf(THREE.BufferGeometry);
    expect(triangleCount(g)).toBeGreaterThan(0);
    // no NaN normals
    const nrm = g.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < nrm.length; i++) expect(Number.isFinite(nrm[i]!)).toBe(true);
  });

  it('default radius 0.05; defaults radialSegments=10 tubularSegments=64 closed=false', () => {
    const g = firstMesh(interpretSource('tube { point 0,0,0 point 1,0,0 }'));
    // tubularSegments*radialSegments*2 = 64*10*2 = 1280
    expect(triangleCount(g)).toBe(1280);
  });

  it('radialSegments + tubularSegments params', () => {
    const g = firstMesh(interpretSource('tube radialSegments:8 tubularSegments:16 { point 0,0,0 point 1,0,0 }'));
    expect(triangleCount(g)).toBe(16 * 8 * 2);
  });

  it('closed:true', () => {
    expect(() => interpretSource('tube closed:true { point 0,0,0 point 1,0,0 point 1,1,0 point 0,1,0 }')).not.toThrow();
    expect(() => interpretSource('tube closed:false { point 0,0,0 point 1,0,0 }')).not.toThrow();
  });

  it('point comma + space forms', () => {
    expect(() => interpretSource('tube { point 0,0,0 point 1 0 0 }')).not.toThrow();
  });
});

describe('B3D v3 tube: embedded let / if / for point collector', () => {
  it('for loop generating points (spiral handrail)', () => {
    const src = `
tube radius:0.03 tubularSegments:96 {
  for i in 0..96 {
    let a = i * 360 / 96
    point cos(a) * 0.6, i * 0.02, sin(a) * 0.6
  }
}`;
    const g = firstMesh(interpretSource(src));
    expect(triangleCount(g)).toBe(96 * 10 * 2);
    const nrm = g.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < nrm.length; i++) expect(Number.isFinite(nrm[i]!)).toBe(true);
  });

  it('embedded let + if/else inside tube block', () => {
    const src = `
tube {
  let r = 1
  point 0,0,0
  for i in 1..4 {
    if i % 2 == 0 { point i, r, 0 } else { point i, -r, 0 }
  }
  point 5,0,0
}`;
    expect(() => interpretSource(src)).not.toThrow();
  });

  it('nested for', () => {
    expect(() => interpretSource('tube { for i in 0..2 { for j in 0..2 { point i,j,0 } } }')).not.toThrow();
  });

  it('bounded for MAX_LOOP_ITERS inside tube', () => {
    expect(() => interpretSource('tube { for i in 0..100000 { point i,0,0 } }')).toThrow(DslError);
  });

  it('embedded let referencing fn', () => {
    expect(() => interpretSource('fn amp(i)=i*0.1\ntube { for i in 0..4 { point i, amp(i), 0 } }')).not.toThrow();
  });
});

describe('B3D v3 tube: radiusEnd taper', () => {
  it('radiusEnd default = radius (constant); radiusEnd tapers', () => {
    const src = (end: string): string => `tube radius:0.1 radiusEnd:${end} radialSegments:8 tubularSegments:16 { point 0,0,0 point 1,0,0 point 2,0,0 }`;
    const gConst = firstMesh(interpretSource(src('0.1')));
    const gTaper = firstMesh(interpretSource(src('0.01')));
    // both same triangle count
    expect(triangleCount(gTaper)).toBe(triangleCount(gConst));
    // tapered version differs
    const a = gConst.getAttribute('position').array as Float32Array;
    const b = gTaper.getAttribute('position').array as Float32Array;
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it('smooth taper along t∈[0,1]: end radius at last ring ~ radiusEnd', () => {
    // straight line along X; radial direction ~ Y/Z; measure cross-section extent at start vs end
    const g = firstMesh(interpretSource('tube radius:0.2 radiusEnd:0.05 radialSegments:16 tubularSegments:8 { point 0,0,0 point 1,0,0 }'));
    const pos = g.getAttribute('position').array as Float32Array;
    const ringVerts = 16 + 1;
    // first ring center ~ (0,0,0); last ring center ~ curve end; measure radial distance from axis (X axis)
    const radial = (ringIdx: number): number[] => {
      const out: number[] = [];
      for (let j = 0; j < ringVerts; j++) { const i = (ringIdx * ringVerts + j) * 3; const y = pos[i + 1]!; const z = pos[i + 2]!; out.push(Math.hypot(y, z)); }
      return out;
    };
    const first = radial(0); const last = radial(8);
    const avg = (a: number[]): number => a.reduce((s, v) => s + v, 0) / a.length;
    expect(avg(first)).toBeCloseTo(0.2, 1);
    expect(avg(last)).toBeCloseTo(0.05, 1);
  });

  it('no NaN normals when tapering', () => {
    const g = firstMesh(interpretSource('tube radius:0.2 radiusEnd:0 tubularSegments:32 { point 0,0,0 point 1,1,1 point 2,0,0 }'));
    const n = g.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < n.length; i++) expect(Number.isFinite(n[i]!)).toBe(true);
  });
});

describe('B3D v3 tube: degenerate guard + caps', () => {
  it('< 2 points throws DslError', () => {
    expect(() => interpretSource('tube { point 0,0,0 }')).toThrow(DslError);
    expect(() => interpretSource('tube { }')).toThrow(DslError);
  });

  it('fewer than 2 distinct points throws (duplicate consecutive points)', () => {
    expect(() => interpretSource('tube { point 1,1,1 point 1,1,1 }')).toThrow(DslError);
    expect(() => interpretSource('tube { point 1,1,1 point 1,1,1 point 1,1,1 }')).toThrow(DslError);
  });

  it('zero-length curve throws (no NaN normals)', () => {
    expect(() => interpretSource('tube { point 0,0,0 point 0,0,0 }')).toThrow(DslError);
  });

  it('duplicate consecutive points deduped; >=2 distinct remain OK', () => {
    const g = firstMesh(interpretSource('tube { point 0,0,0 point 0,0,0 point 1,0,0 point 1,0,0 }'));
    const n = g.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < n.length; i++) expect(Number.isFinite(n[i]!)).toBe(true);
  });

  it('triangle cap pre-allocation (MAX_TRIS_PER_NODE / MAX_TOTAL_TRIS)', () => {
    // huge tubularSegments * radialSegments
    expect(() => interpretSource('tube tubularSegments:8192 radialSegments:8192 { point 0,0,0 point 1,0,0 }')).toThrow(DslError);
    expect(() => interpretSource(`tube tubularSegments:8192 radialSegments:16 { point 0,0,0 point 1,0,0 }`)).toThrow(/cap/);
    // huge segment counts rejected before allocation
    expect(() => interpretSource('tube tubularSegments:100000 { point 0,0,0 point 1,0,0 }')).toThrow(DslError);
    // total cap
    expect(MAX_TOTAL_TRIS).toBeGreaterThan(0);
  });

  it('MAX_TRIS_PER_NODE constant exported', () => { expect(MAX_TRIS_PER_NODE).toBe(150_000); });
});

describe('B3D v3 tube: inline material overrides + name', () => {
  it('material/color/roughness/metalness/opacity/emissive/emissiveIntensity/name', () => {
    const n = interpretSource('tube radius:0.05 color:#ff0000 roughness:0.3 metalness:0.7 opacity:0.5 emissive:#00ff00 emissiveIntensity:2 name:cable { point 0,0,0 point 1,0,0 }')[0]!;
    expect(n.kind).toBe('mesh');
    expect(n.name).toBe('cable');
    if (n.kind === 'mesh') {
      expect(n.material.color).toBe('#ff0000');
      expect(n.material.roughness).toBeCloseTo(0.3);
      expect(n.material.metalness).toBeCloseTo(0.7);
      expect(n.material.opacity).toBeCloseTo(0.5);
      expect(n.material.emissive).toBe('#00ff00');
      expect(n.material.emissiveIntensity).toBeCloseTo(2);
    }
  });

  it('material:name', () => {
    const n = interpretSource('mat gold color:#d8b24a\nmaterial default\ntube material:gold { point 0,0,0 point 1,0,0 }')[0]!;
    if (n.kind === 'mesh') expect(n.material.color).toBe('#d8b24a');
  });
});

describe('B3D v3 tube: standard mesh -> modifiers + transforms + anchors', () => {
  const base = 'tube radius:0.1 tubularSegments:16 { point 0,0,0 point 1,0,0 point 1,1,0 }';

  it('at / rot / scale', () => {
    const n = interpretSource(`${base}\nat 1,0,0\nrot 0,90,0\nscale 2`)[0]!;
    expect(n.matrix.elements[12]!).toBeCloseTo(1);
  });

  it('subdivide', () => { expect(() => interpretSource(`${base}\nsubdivide level:1`)).not.toThrow(); });
  it('sculpt', () => { expect(() => interpretSource(`${base}\nsculpt mode:pull at:0.5,0,0 radius:0.5 strength:0.1`)).not.toThrow(); });
  it('displace', () => { expect(() => interpretSource(`${base}\ndisplace strength:0.05 scale:2 seed:1`)).not.toThrow(); });
  it('deform', () => { expect(() => interpretSource(`${base}\ndeform type:twist axis:y amount:30`)).not.toThrow(); });
  it('smooth', () => { expect(() => interpretSource(`${base}\nsmooth iterations:1`)).not.toThrow(); });

  it('mirror', () => { expect(interpretSource(`${base}\nmirror x`).length).toBe(2); });
  it('array', () => { expect(countMeshes(interpretSource(`${base}\narray count:3 offset:2,0,0`))).toBe(3); });
  it('radial', () => { expect(countMeshes(interpretSource(`${base}\nradial count:4 axis:y`))).toBe(4); });

  it('anchor on tube', () => {
    const n = interpretSource(`${base}\nanchor tip at:1,1,0`)[0]!;
    expect(n.anchors.has('tip')).toBe(true);
    expect(() => interpretSource(`${base}\nanchor tip at:1,1,0\nverify_touch ... .tip at:1,1,0`)).toThrow(); // malformed -> safe
  });

  it('anchor + verify on tube world position', () => {
    const r = interpret(`${base}\nanchor end at:1,1,0\nat 1,0,0\nverify_touch mytube.end at:2,1,0 tol:0.01`.replace('mytube', 'tube1').replace('tube radius', 'tube name:tube1 radius'));
    expect(r.nodes.length).toBe(1);
  });

  it('inside struct + group', () => {
    expect(countMeshes(interpretSource(`struct Cable() { ${base} }\nCable()`))).toBe(1);
    expect(countMeshes(interpretSource(`group g { ${base} }`))).toBe(1);
  });
});
