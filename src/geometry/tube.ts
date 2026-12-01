import * as THREE from 'three';
import { DslError } from '../dsl/errors';

export interface TubeParams {
  radius: number;
  radiusEnd: number;
  radialSegments: number;
  tubularSegments: number;
  closed: boolean;
}

/**
 * B3D v3 `tube`: Catmull-Rom curve + TubeGeometry with optional linear cross-section taper.
 *
 * - base curve: `new THREE.CatmullRomCurve3(points, closed)`
 * - `radiusEnd` (default = radius): smoothly tapers tube cross-section along t∈[0,1];
 *   per-ring scale `r(t) = lerp(radius, radiusEnd, t)`, `t = ringIndex / tubularSegments`.
 * - when `closed`, the duplicated closing ring uses r(0) so the seam stays watertight.
 * - constant radius uses plain `TubeGeometry`.
 * - caller guarantees >= 2 distinct, non-consecutive-duplicate points + non-zero curve length
 *   (also enforced here defensively) so Three.js never emits NaN normals.
 */
export function buildTube(points: THREE.Vector3[], p: TubeParams, line: number): THREE.BufferGeometry {
  if (points.length < 2) throw new DslError(`tube needs at least 2 'point' entries`, line, 1, 'semantic');

  const tubularSegments = Math.max(1, Math.floor(p.tubularSegments));
  const radialSegments = Math.max(3, Math.floor(p.radialSegments));
  const radius = p.radius;
  const radiusEnd = p.radiusEnd;
  if (!Number.isFinite(radius) || radius < 0) throw new DslError(`tube radius must be finite and >= 0`, line, 1, 'semantic');
  if (!Number.isFinite(radiusEnd) || radiusEnd < 0) throw new DslError(`tube radiusEnd must be finite and >= 0`, line, 1, 'semantic');

  const curve = new THREE.CatmullRomCurve3(points.map((v) => v.clone()), p.closed);

  // defensive: non-zero curve length
  const len = curveLength(points, p.closed);
  if (!(len > 1e-6)) throw new DslError(`tube curve has zero length`, line, 1, 'semantic');

  const tapered = radiusEnd !== radius;

  // build with unit radius when tapering, then scale rings; else direct TubeGeometry
  const baseRadius = tapered ? 1 : radius;
  const geom = new THREE.TubeGeometry(curve, tubularSegments, baseRadius, radialSegments, p.closed);

  if (tapered) applyTaper(geom, curve, tubularSegments, radialSegments, radius, radiusEnd, p.closed);

  // ensure no NaN normals; recompute
  geom.computeVertexNormals();
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function applyTaper(
  geom: THREE.BufferGeometry, curve: THREE.CatmullRomCurve3, tubularSegments: number, radialSegments: number,
  radius: number, radiusEnd: number, closed: boolean,
): void {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute;
  const arr = pos.array as Float32Array;
  const ringVerts = radialSegments + 1;
  const ringCount = tubularSegments + 1;
  const center = new THREE.Vector3();
  const tmp = new THREE.Vector3();

  for (let i = 0; i < ringCount; i++) {
    // ring t; when closed, duplicated closing ring (i==tubularSegments) wraps to ring 0 -> r(0)
    let t = i / tubularSegments;
    if (closed && i === tubularSegments) t = 0;
    const r = radius + (radiusEnd - radius) * t; // lerp(radius, radiusEnd, t)
    curve.getPointAt(closed && i === tubularSegments ? 0 : Math.min(1, t), center);
    for (let j = 0; j < ringVerts; j++) {
      const idx = (i * ringVerts + j) * 3;
      tmp.set(arr[idx]!, arr[idx + 1]!, arr[idx + 2]!);
      // original built at unit radius; re-scale radial offset by r(t)
      tmp.sub(center).multiplyScalar(r).add(center);
      arr[idx] = tmp.x; arr[idx + 1] = tmp.y; arr[idx + 2] = tmp.z;
    }
  }
  pos.needsUpdate = true;
}

function curveLength(points: THREE.Vector3[], closed: boolean): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += points[i - 1]!.distanceTo(points[i]!);
  if (closed && points.length > 1) len += points[points.length - 1]!.distanceTo(points[0]!);
  return len;
}
