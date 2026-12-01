import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { interpretSource, type MaterialSpec } from '../src/dsl/interpreter';
import { makeStandardMaterial } from '../src/viewport/scene';
import { DslError } from '../src/dsl/errors';

function matOf(src: string): MaterialSpec {
  const n = interpretSource(src)[0]!;
  if (n.kind !== 'mesh') throw new Error('not mesh');
  return n.material;
}

describe('B3D v3 materials: opacity / emissive / emissiveIntensity parsing', () => {
  it('defaults: opacity=1, emissive=#000000, emissiveIntensity=0', () => {
    const m = matOf('box');
    expect(m.opacity).toBe(1);
    expect(m.emissive).toBe('#000000');
    expect(m.emissiveIntensity).toBe(0);
    expect(m.color).toBe('#c8c8c8'); expect(m.roughness).toBe(0.8); expect(m.metalness).toBe(0);
  });

  it('opacity parsed + clamped 0..1', () => {
    expect(matOf('box opacity:0.5').opacity).toBeCloseTo(0.5);
    expect(matOf('box opacity:0').opacity).toBe(0);
    expect(matOf('box opacity:1').opacity).toBe(1);
    expect(matOf('box opacity:5').opacity).toBe(1);
    expect(matOf('box opacity:-1').opacity).toBe(0);
  });

  it('emissive #hex', () => {
    expect(matOf('box emissive:#ff0000').emissive).toBe('#ff0000');
    expect(matOf('box emissive:#f00').emissive).toBe('#f00');
  });

  it('emissiveIntensity parsed + clamped 0..10', () => {
    expect(matOf('box emissive:#fff emissiveIntensity:3').emissiveIntensity).toBeCloseTo(3);
    expect(matOf('box emissiveIntensity:100').emissiveIntensity).toBe(10);
    expect(matOf('box emissiveIntensity:-1').emissiveIntensity).toBe(0);
  });

  it('emissiveIntensity default 1.0 when emissive is given, else 0', () => {
    expect(matOf('box emissive:#fff').emissiveIntensity).toBe(1.0);
    expect(matOf('box').emissiveIntensity).toBe(0);
    // explicit intensity overrides default
    expect(matOf('box emissive:#fff emissiveIntensity:4').emissiveIntensity).toBe(4);
    // intensity without emissive
    expect(matOf('box emissiveIntensity:2').emissiveIntensity).toBe(2);
  });

  it('`mat` named materials support new keys', () => {
    const src = `
mat glow color:#000000 emissive:#ffaa00 emissiveIntensity:2 roughness:0.5
mat glass color:#ffffff opacity:0.3
material glow
box name:g
material glass
box name:glass`;
    const nodes = interpretSource(src);
    const g = nodes.find((n) => n.name === 'g')!;
    const glass = nodes.find((n) => n.name === 'glass')!;
    if (g.kind === 'mesh') { expect(g.material.emissive).toBe('#ffaa00'); expect(g.material.emissiveIntensity).toBe(2); }
    if (glass.kind === 'mesh') { expect(glass.material.opacity).toBeCloseTo(0.3); }
  });

  it('mat + inline node overrides compose', () => {
    const src = `mat base color:#fff roughness:0.2\nmaterial base\nbox opacity:0.5 emissive:#00ff00 emissiveIntensity:1.5`;
    const m = matOf(src);
    expect(m.roughness).toBeCloseTo(0.2); expect(m.opacity).toBeCloseTo(0.5); expect(m.emissive).toBe('#00ff00'); expect(m.emissiveIntensity).toBeCloseTo(1.5);
  });

  it('inline overrides on tube', () => {
    const n = interpretSource('tube opacity:0.4 emissive:#fff emissiveIntensity:2 color:#f00 { point 0,0,0 point 1,0,0 }')[0]!;
    if (n.kind === 'mesh') { expect(n.material.opacity).toBeCloseTo(0.4); expect(n.material.emissive).toBe('#fff'); expect(n.material.emissiveIntensity).toBe(2); }
  });

  it('mat emissive + node-level intensity-only override', () => {
    const src = `mat glow emissive:#fff emissiveIntensity:1\nmaterial glow\nbox emissiveIntensity:5`;
    expect(matOf(src).emissiveIntensity).toBe(5);
  });
});

describe('B3D v3 materials: MeshStandardMaterial application', () => {
  const spec = (over: Partial<MaterialSpec>): MaterialSpec => ({ color: '#ffffff', roughness: 0.5, metalness: 0, opacity: 1, emissive: '#000000', emissiveIntensity: 0, ...over });

  it('maps to THREE.MeshStandardMaterial', () => {
    const m = makeStandardMaterial(spec({ opacity: 0.4, emissive: '#00ff00', emissiveIntensity: 2, color: '#ff0000', roughness: 0.3, metalness: 0.7 }));
    expect(m).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(m.opacity).toBeCloseTo(0.4);
    expect(m.emissive.getHexString()).toBe('00ff00');
    expect(m.emissiveIntensity).toBeCloseTo(2);
    expect(m.color.getHexString()).toBe('ff0000');
    expect(m.roughness).toBeCloseTo(0.3); expect(m.metalness).toBeCloseTo(0.7);
  });

  it('transparent = opacity < 1; depthWrite = opacity >= 1', () => {
    const opaque = makeStandardMaterial(spec({ opacity: 1 }));
    expect(opaque.transparent).toBe(false); expect(opaque.depthWrite).toBe(true);
    const translucent = makeStandardMaterial(spec({ opacity: 0.5 }));
    expect(translucent.transparent).toBe(true); expect(translucent.depthWrite).toBe(false);
    const transparent = makeStandardMaterial(spec({ opacity: 0 }));
    expect(transparent.transparent).toBe(true); expect(transparent.depthWrite).toBe(false);
  });

  it('emissive defaults #000000 / intensity 0', () => {
    const m = makeStandardMaterial(spec({}));
    expect(m.emissive.getHexString()).toBe('000000'); expect(m.emissiveIntensity).toBe(0);
  });
});

describe('B3D v3 materials: GLB (.GLB) export preserves optical props', () => {
  it('GLTFExporter receives opacity/transparent + emissive + emissiveIntensity', async () => {
    // shim FileReader for node env
    const g = globalThis as unknown as { FileReader?: unknown };
    const prevFR = g.FileReader;
    class FR { result: unknown = null; onloadend: (() => void) | null = null;
      async readAsArrayBuffer(b: Blob): Promise<void> { this.result = await b.arrayBuffer(); queueMicrotask(() => this.onloadend?.()); }
      readAsDataURL(): void { this.result = 'data:;base64,'; queueMicrotask(() => this.onloadend?.()); } }
    g.FileReader = FR;
    try {
      const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
      const m = makeStandardMaterial({ color: '#ff0000', roughness: 0.5, metalness: 0, opacity: 0.4, emissive: '#00ff00', emissiveIntensity: 2 });
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m);
      const scene = new THREE.Scene(); scene.add(mesh);
      const buf: ArrayBuffer = await new Promise((resolve, reject) => {
        new GLTFExporter().parse(scene, (r) => resolve(r as ArrayBuffer), reject, { binary: true });
      });
      const bytes = Buffer.from(buf);
      const jsonLen = bytes.readUInt32LE(12);
      const json = JSON.parse(bytes.subarray(20, 20 + jsonLen).toString('utf8')) as { materials: Array<Record<string, unknown>>; extensionsUsed?: string[] };
      const mat = json.materials[0]!;
      const pbr = mat.pbrMetallicRoughness as { baseColorFactor: number[] };
      expect(pbr.baseColorFactor[3]).toBeCloseTo(0.4); // opacity
      expect(mat.alphaMode).toBe('BLEND');
      expect(mat.emissiveFactor).toEqual([0, 1, 0]);
      const ext = mat.extensions as { KHR_materials_emissive_strength?: { emissiveStrength: number } } | undefined;
      expect(ext?.KHR_materials_emissive_strength?.emissiveStrength).toBe(2);
      expect(json.extensionsUsed).toContain('KHR_materials_emissive_strength');
    } finally { g.FileReader = prevFR; }
  });
});

describe('B3D v3 materials: still strict', () => {
  it('unknown material key still rejected', () => { expect(() => interpretSource('box opacity2:1')).toThrow(DslError); });
  it('emissive requires #hex', () => { expect(() => interpretSource('box emissive:1')).toThrow(DslError); });
});
