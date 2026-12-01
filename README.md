# build3dllm

Web-based 3D modeling & sculpting environment powered by **Three.js**, with a compact,
token-efficient, LLM-friendly DSL called **B3D**. No `eval`/`new Function`: a hand-written
lexer → recursive-descent parser → AST interpreter, operating directly on `BufferGeometry`
vertices. **Vite + strict TypeScript**, minimal dependencies.

## Run

```sh
npm install
npm run dev      # dev server
npm run test     # vitest run
npm run build    # tsc --noEmit && vite build  (zero warnings)
```

## UI

Split screen: **left** monospace editor w/ line numbers + error diagnostics + **Presets**;
**right** full-height Blender-style viewport (`#2b2b2b`, `GridHelper`, RGB axes, `OrbitControls`,
3-point + hemisphere studio lighting, soft shadows). Toolbar: **Wireframe**, **Grid**,
**Reset Camera**, **Export .GLB** (`GLTFExporter`), **Copy LLM Prompt**. Live re-parse/re-render
with **150 ms debounce**; camera preserved; geometries/materials `.dispose()`d on rebuild;
on a syntax/semantic error the **last valid scene stays** and `L<n>: message` shows in the
status bar; HUD shows **vertex/triangle count**.

## B3D grammar (essentials)

Line-based; `#` comments; blocks `{ }`; one statement per line. Numbers incl. `.5`,`1e-3`;
angles in **degrees**; colors `#rgb/#rrggbb`. **Canonical vectors `key:x,y,z`** (expressions
allowed); space form `key:x y z` only for tight atoms. `let name = <numeric expr>`
(`+ - * / ( )`, `pi`/`tau`/`e`, scoped). Full reference: `src/llmPrompt.ts`, `src/dsl/*`.

```
mat steel color:#b9c4cf roughness:0.35 metalness:0.9
material steel

group part {
  sphere radius:1 widthSegments:64 heightSegments:32
    subdivide level:1
    sculpt mode:pull at:0,0.5,0 radius:0.8 strength:0.2 falloff:smooth
    sculpt mode:pinch at:0,1,0 radius:0.4 strength:0.15
    displace strength:0.05 scale:2 seed:7
    smooth iterations:1
  at 0,0,0
  rot 0,45,0
  scale 1,1,1
  mirror x
  array count:3 offset:2,0,0
  radial count:6 axis:y
}
```

**Primitives** (segments for sculpting): `box`, `sphere`, `cylinder`, `cone`, `torus`, `plane`,
`lathe { point r y … }`, `extrude depth bevel … { point x y … }`, `profile` (flat `depth:0`;
`depth:0`+`bevel:0`→`ShapeGeometry`), `material:name color:#… roughness metalness name`.
**Transforms/org:** `at`, `rot`, `scale`, `mirror x|y|z`, `array count offset`, `radial count axis`,
`group name { … }`. `mirror` reflects across **parent origin after node at/rot/scale**, bakes
flipped winding + normals; `mirror|array|radial` compose multiplicatively in source order.
**Vertex modifiers** (mesh nodes only; **not** on groups; recompute normals; seam-safe ≤1e-5):
`subdivide level:1..3` (×4, welded, **150k-tri/node cap**→`DslError`),
`sculpt mode:push|pull|smooth|pinch at radius strength falloff:smooth|linear`,
`displace strength scale seed`, `deform type:taper|twist|bend axis amount dir`, `smooth iterations`.

Errors are `DslError { kind, line, col }` with exact 1-based line numbers.

## Structure

```
src/dsl/{lexer,ast,expr,parser,interpreter,errors}.ts
src/geometry/{build,modifiers}.ts
src/viewport/scene.ts
src/{main,presets,llmPrompt,styles.css}
tests/*.test.ts
```
