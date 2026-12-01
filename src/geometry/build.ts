import * as THREE from 'three';
import type { PrimKind } from '../dsl/ast';
import { DslError } from '../dsl/errors';

/** Flat bag of numeric/ident params extracted from a primitive statement. */
export type PrimitiveParams = Record<string, number | string>;

function num(p: PrimitiveParams, key: string, dflt: number): number {
  const v = p[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function bool(p: PrimitiveParams, key: string, dflt: boolean): boolean {
  const v = p[key];
  if (typeof v === 'number') return v !== 0;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return dflt;
}

const seg = (v: number, min: number): number => Math.max(min, Math.floor(v));

/** Build a Three.js BufferGeometry for a primitive with sculpting-friendly segments. */
export function buildPrimitive(prim: PrimKind, p: PrimitiveParams, line: number): THREE.BufferGeometry {
  switch (prim) {
    case 'box': {
      const size = num(p, 'size', NaN);
      const w = Number.isNaN(size) ? num(p, 'width', 1) : size;
      const h = Number.isNaN(size) ? num(p, 'height', 1) : size;
      const d = Number.isNaN(size) ? num(p, 'depth', 1) : size;
      return new THREE.BoxGeometry(
        w, h, d,
        seg(num(p, 'widthSegments', 1), 1),
        seg(num(p, 'heightSegments', 1), 1),
        seg(num(p, 'depthSegments', 1), 1),
      );
    }
    case 'sphere': {
      return new THREE.SphereGeometry(
        num(p, 'radius', 1),
        seg(num(p, 'widthSegments', 32), 3),
        seg(num(p, 'heightSegments', 16), 2),
      );
    }
    case 'cylinder': {
      const radius = num(p, 'radius', NaN);
      const top = Number.isNaN(radius) ? num(p, 'radiusTop', 1) : radius;
      const bottom = Number.isNaN(radius) ? num(p, 'radiusBottom', 1) : radius;
      return new THREE.CylinderGeometry(
        top, bottom, num(p, 'height', 2),
        seg(num(p, 'radialSegments', 32), 3),
        seg(num(p, 'heightSegments', 1), 1),
        bool(p, 'openEnded', false),
      );
    }
    case 'cone': {
      return new THREE.ConeGeometry(
        num(p, 'radius', 1), num(p, 'height', 2),
        seg(num(p, 'radialSegments', 32), 3),
        seg(num(p, 'heightSegments', 1), 1),
        bool(p, 'openEnded', false),
      );
    }
    case 'torus': {
      return new THREE.TorusGeometry(
        num(p, 'radius', 1), num(p, 'tube', 0.4),
        seg(num(p, 'radialSegments', 24), 3),
        seg(num(p, 'tubularSegments', 48), 3),
        (num(p, 'arc', 360) * Math.PI) / 180,
      );
    }
    case 'plane': {
      return new THREE.PlaneGeometry(
        num(p, 'width', 1), num(p, 'height', 1),
        seg(num(p, 'widthSegments', 1), 1),
        seg(num(p, 'heightSegments', 1), 1),
      );
    }
    case 'lathe':
    case 'profile':
    case 'extrude':
      throw new DslError(`'${prim}' is not built via buildPrimitive`, line, 1, 'semantic');
  }
}
