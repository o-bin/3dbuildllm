/**
 * B3D v4 CLI Geometry Inspector.
 *   npm run inspect -- <file.b3d>
 *
 * Parses + interprets a `.b3d` file and prints totals (nodes/verts/tris),
 * world-space bounding box for each named node/group, any DslError, warnings
 * (node drops below y=0, or a `sculpt` command moved 0 vertices / out of range),
 * and B3D v3 + v4 geometric contracts (`assert` + `verify_*`, including the 4-phase
 * DAG-assembly `link`/`link_span` then contract phase) as
 * `contracts: P passed, F failed` with every failed verifier + measured values + line.
 * Exit code 1 on any DslError OR any failed contract (F > 0).
 */
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { interpret, type SceneNode } from '../src/dsl/interpreter';
import { DslError } from '../src/dsl/errors';

interface BBox { min: THREE.Vector3; max: THREE.Vector3; }

function emptyBBox(): BBox { return { min: new THREE.Vector3(Infinity, Infinity, Infinity), max: new THREE.Vector3(-Infinity, -Infinity, -Infinity) }; }
function expandBox(acc: BBox, p: THREE.Vector3): void { acc.min.min(p); acc.max.max(p); }
function boxValid(b: BBox): boolean { return b.min.x <= b.max.x && b.min.y <= b.max.y && b.min.z <= b.max.z; }

/** Compute world-space AABB; also invoke `onNode` for every node with its own world-space bbox. */
function walk(node: SceneNode, parentMatrix: THREE.Matrix4, onNode: (n: SceneNode, bbox: BBox | null) => void): BBox {
  const world = parentMatrix.clone().multiply(node.matrix);
  const own = emptyBBox();
  if (node.kind === 'mesh') {
    const g = node.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    const bb = g.boundingBox;
    if (bb) {
      const { min, max } = bb;
      const corners = [
        [min.x, min.y, min.z], [min.x, min.y, max.z], [min.x, max.y, min.z], [min.x, max.y, max.z],
        [max.x, min.y, min.z], [max.x, min.y, max.z], [max.x, max.y, min.z], [max.x, max.y, max.z],
      ];
      for (const [x, y, z] of corners) { const p = new THREE.Vector3(x, y, z).applyMatrix4(world); expandBox(own, p); }
    }
  } else {
    for (const c of node.children) { const childBox = walk(c, world, onNode); mergeBox(own, childBox); }
  }
  const valid = boxValid(own);
  onNode(node, valid ? own : null);
  return own;
}

function mergeBox(into: BBox, from: BBox): void { if (boxValid(from)) { into.min.min(from.min); into.max.max(from.max); } }

function fmt(v: THREE.Vector3): string { return `(${fmtN(v.x)},${fmtN(v.y)},${fmtN(v.z)})`; }
function fmtN(n: number): string { const r = Math.abs(n) < 1e-9 ? 0 : n; return Number(r.toFixed(4)).toString(); }

function main(): void {
  const file = process.argv[2];
  if (!file) { console.error('usage: npm run inspect -- <file.b3d>'); process.exitCode = 1; return; }

  let source: string;
  try { source = readFileSync(file, 'utf8'); }
  catch (e) { console.error(`cannot read ${file}: ${(e as Error).message}`); process.exitCode = 1; return; }

  console.log(`file: ${file}`);

  try {
    const result = interpret(source);
    const { stats, warnings, sculpts, contracts } = result;
    console.log('ok');
    console.log(`nodes: ${stats.nodes} (meshes ${stats.meshes}, groups ${stats.groups})`);
    console.log(`verts: ${stats.verts}`);
    console.log(`tris: ${stats.tris}`);

    // world-space bbox for each named node/group + below-y=0 warnings
    const named: Array<{ name: string; kind: string; bbox: BBox }> = [];
    const belowY = new Set<string>();
    const identity = new THREE.Matrix4();
    const visit = (n: SceneNode, bbox: BBox | null): void => {
      if (n.name !== undefined && bbox) named.push({ name: n.name, kind: n.kind, bbox });
      if (bbox && bbox.min.y < -1e-6) belowY.add(n.name ?? `${n.kind}`);
    };
    const root = emptyBBox();
    for (const n of result.nodes) { const b = walk(n, identity, visit); mergeBox(root, b); }

    if (named.length > 0) {
      console.log('named nodes:');
      for (const it of named) console.log(`  ${it.name}  kind=${it.kind}  min=${fmt(it.bbox.min)}  max=${fmt(it.bbox.max)}`);
    } else {
      console.log('named nodes: (none)');
    }

    const allWarnings = [...warnings];
    // sculpt moved-0 warnings (also exposed in `sculpts`)
    for (const s of sculpts) {
      if (s.moved === 0 && !allWarnings.some((w) => w.includes(`L${s.line}`))) {
        allWarnings.push(`sculpt at L${s.line}:C${s.col} moved 0 vertices (out of range)`);
      }
    }
    for (const b of belowY) allWarnings.push(`node '${b}' drops below y=0`);

    if (allWarnings.length > 0) {
      console.log('warnings:');
      for (const w of allWarnings) console.log(`  - ${w}`);
    } else {
      console.log('warnings: (none)');
    }

    // ---------------- B3D v3 + v4 geometric contracts (Phase 3 on settled world matrices) ----------------
    const passed = contracts.filter((c) => c.passed).length;
    const failed = contracts.length - passed;
    console.log(`contracts: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      for (const c of contracts) {
        if (!c.passed) {
          console.log(`  FAILED ${c.kind} L${c.line}:C${c.col}: ${c.message}`);
          // B3D v5.6e: surface world-space defect location cleanly when present (message keeps `at (x,y,z)`)
          const m = /at \(([^)]+)\)/.exec(c.message);
          if (m) console.log(`    defect at (${m[1]})`);
        }
      }
      process.exitCode = 1;
    }
  } catch (e) {
    if (e instanceof DslError) {
      console.log(`DslError [${e.kind}] L${e.line}:C${e.col}: ${e.message}`);
    } else {
      console.log(`DslError: ${(e as Error).message}`);
    }
    process.exitCode = 1;
  }
}

main();
