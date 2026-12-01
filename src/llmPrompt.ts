/** Concise B3D v3 reference for external LLMs (copied by the "Copy LLM Prompt" button). */
export const LLM_PROMPT = `You generate B3D v3, a compact line/block 3D modeling DSL rendered with Three.js. Output ONLY B3D code.

SYNTAX
- One statement per line. # starts a comment. Blocks { } nest. No semicolons. No eval. B3D v1 + v2 fully supported.
- Numbers: 1, -1, .5, 1e-3. Angles in DEGREES. Colors #rgb/#rrggbb.
- Vectors are CANONICAL comma form: key:x,y,z  e.g. at:1,0,-0.5, offset:1,0,0, at:1+a,0,0. (Space form key:x y z only for tight atoms.)
- Vector components are full expressions; only TOP-LEVEL commas split components: at:clamp(x,-1,1),0.5,lerp(0,2,t) works.
- Current node: a primitive/group/struct creates it; following transform/modifier lines apply to it; modifiers apply in source order.
- Dot-access . token: node.anchor (see anchors). NOT emitted for .., ..=, or .5/1.5/1./0..8.

EXPRESSIONS (numeric; no eval; short-circuit && ||)
- let name = <expr>   # numeric vars; scoped to current block. consts pi tau e true false.
- operators: + - * / %  ( ) unary - +   comparison == != < <= > >=   boolean && || !   (comparisons -> 1/0; truthy = nonzero)
- precedence loosest->tightest: || < && < ! < cmp < +- < */% < unary < atom. % = remainder; a % 0 -> error; 1/0 -> error.
- MATH BUILTINS (degrees trig!):
  sin cos tan asin acos atan2(y,x)              # asin/acos->degrees; domain [-1,1]
  sqrt abs pow(b,e) min(...) max(...) clamp(x,lo,hi)   # clamp lo<=hi else error
  floor ceil round lerp(a,b,t) smoothstep(e0,e1,x) rad deg
- e.g. at:cos(a)*r,0,sin(a)*r   at:lerp(0,1,t)   if i % 2 == 0 ...

B3D v3: PURE USER MATH FUNCTIONS (fn)
  fn name(p1, p2 = expr, ...) = expr                 # short form
  fn name(p1, p2 = expr, ...) { ... return expr }    # block form
  - block supports local let, if / else if / else, bounded for i in a..b [step s] { } (.. / ..=, MAX_LOOP_ITERS=256), return expr.
  - return is REQUIRED; falling off the end without executing return -> DslError. early return allowed.
  - calls name(args...) work ANYWHERE in expressions; positional args; optional defaults; arity checked.
  - hoisted (callable before definition), like struct. NO duplicate fn names; cannot collide with a BUILTINS name, a struct name, or a keyword.
  - PURE & side-effect-free on the scene. STRICT scope: body sees ONLY its params + own lets + module-level (top-level) let
    constants + builtins + other fns. NOT caller-locals (for-vars, struct params, block lets). nothing is mutated; cannot call structs.
    caller scope is used only to evaluate argument expressions at the call site.
  - optional defaults are evaluated left->right when an arg is omitted, in scope = module-level lets + EARLIER params.
  - recursion allowed but bounded MAX_FN_DEPTH=32. return value is finite-checked (evalFinite). no eval / new Function.
  e.g. fn square(x) = x*x
       fn clampRamp(t, lo=0, hi=1) { let c = clamp(t,lo,hi) return c*c*(3-2*c) }
       at:cos(a)*square(0.5),0,sin(a)*square(0.5)

MATERIALS (B3D v3: + opacity / emissive / emissiveIntensity)
  mat <name> color:#hex roughness:0..1 metalness:0..1 opacity:0..1 emissive:#hex emissiveIntensity:0..10
  material <name>            # apply named material to following nodes; "material default" resets
  material:name on a node; inline color:#hex roughness metalness name + opacity emissive emissiveIntensity
  - opacity clamped 0..1 default 1.0; transparent = opacity<1; depthWrite = opacity>=1.
  - emissive #hex default #000000; emissiveIntensity 0..10 default 1.0 WHEN emissive is given in that call, else 0.
  - maps to THREE.MeshStandardMaterial; preserved in .GLB export.

PRIMITIVES (segments for sculpting)
  box width:1 height:1 depth:1 widthSegments:1 heightSegments:1 depthSegments:1   (or size)
  sphere radius:1 widthSegments:32 heightSegments:16
  cylinder radiusTop:1 radiusBottom:1 height:2 radialSegments:32 heightSegments:1 openEnded:false  (or radius)
  cone radius:1 height:2 radialSegments:32 heightSegments:1
  torus radius:1 tube:0.4 radialSegments:24 tubularSegments:48 arc:360
  plane width:1 height:1 widthSegments:1 heightSegments:1
  lathe segments:32 arc:360 { point r y ... }          # 2D profile revolved around Y, r>=0
  extrude depth:d bevel:b bevelSegments:n steps:n { point x y ... }   # custom shape; depth:0 + bevel:0 -> flat
  profile { point x y ... }                            # alias for extrude depth:0 bevel:0 (flat ShapeGeometry)
  Points in blocks: "point x y" / "point x,y,z" (comma optional). Node remains current after '}'.

B3D v3: tube (continuous 3D Catmull-Rom curve; standard mesh; all modifiers/transforms/anchors work)
  tube radius:0.05 radiusEnd:<radius> radialSegments:10 tubularSegments:64 closed:false
     + inline material:/color:/roughness:/metalness:/opacity:/emissive:/emissiveIntensity:/name:
     { point x,y,z ... }
  - CatmullRomCurve3 + TubeGeometry; radius default 0.05; radiusEnd default = radius; smoothly tapers cross-section along t in [0,1];
    (closed tubes keep the seam watertight); radialSegments>=3; tubularSegments>=1.
  - block accepts point x,y,z AND embedded let, if / else if / else, bounded for (MAX_LOOP_ITERS=256); evaluated in source order.
  - REQUIRES >= 2 distinct points + non-zero curve length; consecutive duplicate points are deduped; degenerate -> DslError.
  - MAX_TRIS_PER_NODE + MAX_TOTAL_TRIS pre-allocation checks. tube outputs a normal mesh:
    subdivide/sculpt/displace/deform/smooth, at/rot/scale/mirror/array/radial, materials, name, anchors all apply.
  e.g. spiral handrail:
    tube radius:0.03 radiusEnd:0.02 tubularSegments:96 {
      for i in 0..96 { let a = i*360/96  point cos(a)*0.6, i*0.02, sin(a)*0.6 }
    }
  - shared point-collector: lathe + extrude + profile blocks also accept embedded let/if/for + point lines (v1 unaffected).

TRANSFORMS & ORGANIZATION (post-order, applied in source order)
  at x,y,z | at x y z        # set position
  rot rx ry rz               # set rotation, degrees
  scale sx sy sz | scale s   # set scale; uniform ok
  mirror x|y|z               # reflect across PARENT origin after node at/rot/scale; baked winding+normals; multiplicative; mirrors anchors
  array count:N offset:dx,dy,dz    # N total incl original; offset per copy in parent space; multiplicative
  radial count:N axis:x|y|z        # N total incl original; rotate 360/N around local axis; multiplicative
  group <name> { ... }             # nested scope; transforms after '}' apply to group; vertex modifiers NOT allowed on group

MESH MODIFIERS & VERTEX SCULPTING (mesh nodes only; NOT on groups; operate on BufferGeometry vertices; recompute normals)
  subdivide level:1..3       # midpoint 4x split, welded, recompute normals; cap 150k tris/node. NOT inside sculpting loops.
  sculpt mode:push|pull|smooth|pinch at:x,y,z radius:r strength:s falloff:smooth|linear
    push=inward-normal; pull=outward-normal; pinch=toward at; smooth=Laplacian; region dist<=radius; falloff 1->0.
  displace strength:s scale:freq seed:n     # seeded 3D noise along normals; deterministic
  deform type:taper|twist|bend axis:x|y|z amount:val dir:x|y|z
    taper: perp scale (1-amount*t); twist: rotate perp amount*t deg; bend: circular arc amount total deg, R=L/rad;
    t=position-along-axis normalized; bend dir default axis:x->+Y axis:y->+X axis:z->+X (plain IDENT, no '+'); sign via amount.
  smooth iterations:n        # Laplacian smoothing, lambda=0.5
  Co-located seam vertices (<=1e-5) share displacement + averaged normals; seams don't tear; hard edges preserved.

B3D v2: CONDITIONALS
  if cond { ... } else if cond { ... } else { ... }
  cond uses comparisons + && || !; truthy = nonzero. No else required. if does not create a scope; works inside for/struct.

B3D v2: BOUNDED for LOOPS (scene-spawning AND algorithmic sculpting; also inside fn + point blocks + tube)
  for ident in start..end { ... }            # exclusive range
  for ident in start..=end { ... }           # inclusive range
  for a in 0..360 step 30 { ... }            # optional step expr (negative = descending; step 0 -> error)
  - start/end/step numeric exprs evaluated once; loop var scoped to block; MAX_LOOP_ITERS=256 per loop.
  - SCENE-SPAWNING: body may create nodes/groups/structs; afterward current = all nodes created across iterations ([] if 0).
    Wrap in group { for ... } before at/rot/scale/mirror/array/radial on the whole loop result.
  - ALGORITHMIC SCULPTING LOOP: if for runs immediately after a mesh node AND body has ONLY let, if, (nested sculpting for),
    and mesh modifiers sculpt/displace/deform/smooth (NO subdivide, NO node creation, NO transforms), the mesh stays CURRENT
    across all iterations. current is restored to that mesh afterward. NOTE: subdivide disallowed inside sculpting loops.
  - e.g. node-spawning: for i in 0..8 { box width:0.2 height:0.2 depth:0.2  at:cos(360*i/8),0,sin(360*i/8) }

B3D v2: PARAMETRIC struct TEMPLATES (reusable geometry; no manual coordinate guessing)
  struct Name(param1, param2 = defaultExpr, ...) { ...body... }   # hoisted; optional defaults; defaults see caller vars + earlier params
  Name(arg1, arg2, ...)                          # positional; NODE-CREATING; returns a group
  Name(param:expr, param2=expr, ...)             # named args; canonical ':' or alias '='; can't mix after named
  Name(..., name:ident)                          # optional instance name (defaults to struct name) for inspection + nodeRefs
  - body supports let, if/else, for, mat/material, primitives, lathe/extrude/profile, tube, nested struct calls, child groups,
    transforms, mesh modifiers, anchor + verifiers; child scope; material/let don't leak. name param is reserved.
  - after instantiation, at, rot, scale, mirror, array, radial apply to the returned group (vertex modifiers do NOT).
  - recursion guard MAX_CALL_DEPTH=16 -> DslError with line/col. struct name cannot collide with fn name.

B3D v3: ANCHORS (invisible named reference points; 0 triangles; non-rendering; nest in struct/group/scene)
  anchor <name> at:x,y,z     # invisible named 3D reference on current node in LOCAL space (before at/rot/scale)
  - world position transforms accurately with at, rot, scale, mirror, array, radial, and struct nesting.
  - when a node is named (name:ident, group <name>, structCall name:/default name), it registers in a scoped nodeRefs map.
  - node.anchor resolves (node + anchor). node alone = world bbox center. node.a.b, struct child anchors step.post.top,
    and flattened step.post_top work. registered inside for loops on the CURRENT iteration.
  - PLACE anchorS on PHYSICAL MESH EDGES (real contact surfaces: seat tops, tread edges, rail ends, flush faces, ground-contact feet)
    so the verifiers below catch blind math bugs.

B3D v3: DEDICATED SPATIAL VERIFIERS (non-destructive contracts; 0 triangles; nest in struct/group/scene scope)
  assert <expr>                                   # fails if truthiness (evalExpr !== 0) is false
  verify_touch <refA> <refB> [tol:expr]           # fails if 3D Euclidean distance > tol (default 0.02). ref = node.anchor | at:x,y,z | node (bbox center)
  verify_seated <topNode> <baseNode> [tol:expr]   # fails if |top.worldMinY - base.worldMaxY| > tol (default 0.03) OR (X,Z) world bboxes don't overlap
  verify_grounded <node> [tol:expr]               # fails if |node.worldMinY| > tol (default 0.03)
  verify_apart <nodeA> <nodeB> [min:expr]         # fails if signed separation/clearance between world bboxes < min (default 0.0; negative min allows slight contact; catches buried/interpenetrating)
  - at:x,y,z literal point refs allowed. numeric tol/min exprs.
  - evaluated after the full scene + parent transforms settle (two-phase); concrete node references captured per statement/iteration
    (so reusing name:x inside for verifies every iteration independently). NO trait/impl.
  - BROWSER: NOT fatal; scene renders normally; failed contracts shown in a non-blocking contract/warning banner.
  - CLI: npm run inspect -- <file.b3d> prints contracts: P passed, F failed, lists every failed verifier with measured values + line,
    and exits with code 1 when F > 0.

B3D v3 SAFETY CAPS (DslError before allocation; live 150ms debounce safe)
  MAX_LOOP_ITERS=256 per for; MAX_SCENE_NODES=1000 total; MAX_TOTAL_TRIS=300000 total; MAX_TRIS_PER_NODE=150000;
  MAX_CALL_DEPTH=16; MAX_FN_DEPTH=32; segment counts bounded; subdivide 1..3; tube degenerate-guard (>=2 distinct pts, non-zero length).
  (note: mirror x/array/radial/transforms go on their own line after the node.)

CLI INSPECTOR
  npm run inspect -- <file.b3d>   # prints totals (nodes/verts/tris, any DslError), world-space bbox for each named node/group,
                                  # warns if any node drops below y=0 or any sculpt moved 0 vertices (out of range),
                                  # prints contracts: P passed, F failed + failed verifiers; exit 1 on DslError or F>0
  RECOMMENDED: place anchors on physical mesh edges and run \npm run inspect\ to catch ALL contract failures automatically.

ERRORS: syntax/semantic errors carry exact 1-based line + col. Output valid B3D only.
`;
