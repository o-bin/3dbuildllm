/** Concise B3D v5 reference for external LLMs (copied by the "Copy LLM Prompt" button). */
export const LLM_PROMPT = `You generate B3D v5, a compact line/block 3D modeling DSL rendered with Three.js. Output ONLY B3D code.
B3D v5 is 100% backward compatible with B3D v1 + v2 + v3 + v4 (everything below keeps working).

===================== B3D v5 =====================
FIRST-CLASS TYPES (DslValue = int | float | vec3 | list; NO 'any', NO eval, NO Math.random)
- 'DslValue' discriminated union: 'int' (Number.isInteger), 'float', 'vec3', 'list'. Untyped v1-v4 numeric semantics preserved.
- optional annotations on 'let', 'fn' params/return, 'struct' params: 'let n: int', 'let v: vec3', 'let xs: list', 'fn f(a: int): vec3', 'struct S(p: float, ...)'. ': int' enforces Number.isInteger at binding (let n: int = 3.5 -> DslError).
- builtins 'int(x)' (truncate finite toward 0), 'float(x)'. 
VEC3 (first-class)
- 'vec3(x,y,z)' / 'vec3(s)' uniform; postfix '.x' '.y' '.z' member in Phase-1 exprs: 'p.y', '(a + b).x', 'vec3(1,2,3).x', 'arr[i].y'. 
  '.x/.y/.z' (value member, DISJOINT from v4 'node.prop' names minX/maxX/minY/maxY/minZ/maxZ/width/height/depth/cx/cy/cz/tris; 'x','y','z' are NOT node props). v4 'assert node.minY' / 'node.width' node-prop reads unaffected + Phase-3-only.
- operators 'vec3+vec3', 'vec3-vec3', '-vec3', 'vec3*scalar', 'scalar*vec3', 'vec3/scalar' (scalar 0 -> DslError), 'vec3==vec3', 'vec3!=vec3'. REJECT 'vec3+scalar', 'vec3*vec3', ordering/'%' on vec3. 
- 'dot(a,b)->float', 'cross(a,b)->vec3', 'length(v)->float', 'distance(a,b)->float', 'normalize(v)->vec3' (|v|<1e-12 -> DslError). 
- overload 'lerp', 'bezier2', 'bezier3', 'hermite', 'catmull' for scalar AND vec3 (per-component; 't' scalar; unclamped). 
- single vec3 anywhere 3D coords accepted: 'at:vecExpr' / 'at vecExpr', 'point vec3Expr', 'sculpt at:vecExpr', 'anchor name at:vecExpr dir:vecExpr up:vecExpr', 'array offset', 'rot', 'scale', 'arch_span up', 'link'/'ground'/'at' refs. existing 'x,y,z' unchanged. 
LIST (first-class)
- literal '[e1, e2, ...]' '[]'; index 'expr[intIdx]' (integer 0<=idx<len -> DslError); chained 'arr[i].y'; 'len(list)->int'. 
- 'push listIdent expr' statement (append; mutates the list variable in current scope; MAX_LIST_LEN=10000). 
- 'fn' purity: fn bodies may create/push LOCAL lists; NEVER mutate caller/module lists (lists cloned on bind/arg/module; clone-on-write). 
CREATE (custom primitive kernel; src/geometry/create.ts; standard mesh SceneNode; all modifiers/transforms/anchor/link/verify_*/GLB work)
- 'create mesh [mat/inline] [name:n] { ... }' raw topology. inside: 'let','if/else',bounded 'for','push', 'vert(x,y,z)'/'vert(vec3)' -> 0-based int idx ('let v0:int = vert(...)' or statement), 'tri i0,i1,i2', 'quad i0,i1,i2,i3' (integer idx [0,vertCount), distinct per triangle -> DslError).
- 'create surface uSegs:N vSegs:M [uClosed][vClosed][capStart][capEnd][mat/inline][name:n] { ... }' parametric formula surface. 
  per 'iu in 0..=uSegs, iv in 0..=vSegs' (welded seam: uClosed nu=uSegs; vClosed nv=vSegs) bind 'iu:int','iv:int','u:float=iu/uSegs','v:float=iv/vSegs'. body 'let','if/else','for','fn', ends 'return vec3Expr' or 'point vec3Expr'. 
  canonical winding 'tri(a,b,c)+tri(a,c,d)' (normal P_u x P_v); 'capStart/capEnd' centroid caps; 'orientOutward' (signed-volume flip V>0); weld + collapsed-pole drop; watertight 'verify_manifold'. 
- 'create loft [uClosed][capStart][capEnd][mat/inline][name:n] { ... }' variable-section sweep. 'ring listOfVec3Expr'; every ring >=3 vec3 + match first count; stitch consecutive + centroid caps; same winding/orient; 'verify_manifold'.
- safety caps BEFORE allocation: MAX_CREATE_VERTS=100000, MAX_TRIS_PER_NODE=150000, MAX_TOTAL_TRIS=300000, MAX_LOOP_ITERS=256, MAX_LIST_LEN=10000.
ARCH_SPAN (two-point pinned arch; Phase-2 DAG)
- 'arch_span [shape:semicircle|catenary|parabola] [rise:expr] [radius:expr] [segments:N] [radialSegments:M] [up:vec3|x,y,z] [pin:ground|structure] from <refA> to <refB> [mat/inline][name:n]'. 'from','to' REQUIRED.
- '<ref>' = 'node.anchor' | 'node.child.anchor' | 'at:x,y,z' ('at:vec3expr') | 'ground(x,z)' (world (x,0,z)). 'ground(x,z)' also valid for 'link'/'link_span'/verifiers. 
- Phase-2: depends on ownerA+ownerB; runs AFTER link/link_span settle; 'TubeGeometry' pinned strictly between final world A,B. 'shape:semicircle' true circular arc height ||B-A||/2 unless 'rise' scales. Reject chord <1e-6 or (B-A)||up. 'pin:ground' verify |y|<=0.02 on both settled endpoints. 'pin:structure' no ground check (use for elevated piers). Register ownerA<->ownerB 'verify_connected'. 
=================================================



SYNTAX
- One statement per line. # starts a comment. Blocks { } nest. No semicolons. No eval. B3D v1 + v2 + v3 fully supported.
- Numbers: 1, -1, .5, 1e-3. Angles in DEGREES. Colors #rgb/#rrggbb.
- Vectors are CANONICAL comma form: key:x,y,z  e.g. at:1,0,-0.5, offset:1,0,0, at:1+a,0,0. (Space form key:x y z only for tight atoms.)
- Vector components are full expressions; only TOP-LEVEL commas split components: at:clamp(x,-1,1),0.5,lerp(0,2,t) works.
- Current node: a primitive/group/struct creates it; following transform/modifier lines apply to it; modifiers apply in source order.
- Dot-access . token: node.anchor (see anchors); node.prop in assert (see node geometry). NOT emitted for .., ..=, or .5/1.5/1./0..8.

EXPRESSIONS (numeric; no eval; short-circuit && ||)
- let name = <expr>   # numeric vars; scoped to current block. consts pi tau e true false.
- operators: + - * / %  ( ) unary - +   comparison == != < <= > >=   boolean && || !   (comparisons -> 1/0; truthy = nonzero)
- precedence loosest->tightest: || < && < ! < cmp < +- < */% < unary < atom. % = remainder; a % 0 -> error; 1/0 -> error.
- MATH BUILTINS (degrees trig!), closed allowlist, pure + deterministic (NO eval / new Function / Math.random):
  sin cos tan asin acos atan2(y,x)              # asin/acos->degrees; domain [-1,1]
  sqrt abs pow(b,e) min(...) max(...) clamp(x,lo,hi)   # clamp lo<=hi else error
  floor ceil round lerp(a,b,t) smoothstep(e0,e1,x) rad deg
- e.g. at:cos(a)*r,0,sin(a)*r   at:lerp(0,1,t)   if i % 2 == 0 ...

B3D v4 EXTENDED PARAMETRIC MATH (all pure/deterministic; trig in DEGREES; DslError on bad domain/arity)
  PARAMETRIC CURVES (scalar; apply per-component for vectors):
    bezier2(p0,p1,p2,t)  bezier3(p0,p1,p2,p3,t)  hermite(p0,m0,p1,m1,t)  catmull(p0,p1,p2,p3,t)
  HYPERBOLIC & EXP/LOG:
    sinh(x) cosh(x) tanh(x) exp(x)  ln(x)   log10(x)   # ln/log10: x<=0 -> DslError
    sign(x) fract(x)                                   # fract = x-floor(x)
  VECTOR / ORIENTATION SCALARS:
    hypot2(x,y) hypot3(x,y,z) dist2(x1,y1,x2,y2) dist3(x1,y1,z1,x2,y2,z2) dot2(x1,y1,x2,y2) dot3(x1,y1,z1,x2,y2,z2)
    yawTo(dx,dz) pitchTo(dx,dy,dz)                     # DEGREES, Three.js XYZ order: rot 0,yaw,pitch. +X forward:
                                                       # rot 0, yawTo(dx,dz), pitchTo(dx,dy,dz) maps local +X onto normalize(dx,dy,dz)
    mixAngle(a,b,t)                                    # shortest-path angular lerp (wrapDeg both)
    wrapDeg(deg)                                       # -> [-180,180)
  EASING & PERIODIC WAVES:
    easeIn(t) easeOut(t) easeInOut(t)                  # quadratic
    remap(x,in0,in1,out0,out1)                         # in0==in1 -> DslError
    tri(t) pingpong(t,len)                             # pingpong len<=0 -> DslError
    step(edge,x) pulse(a,b,x)
  DETERMINISTIC HASH / NOISE (integer hash, NO Math.random):
    hash(seed,idx) -> [0,1)   noise1(x) -> [-1,1]   noise3(x,y,z) -> [-1,1]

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
  - NOTE: node.prop (node geometry) can NEVER be read inside fn (pure); read it in assert. e.g. assert f(crystal.width).
  e.g. fn square(x) = x*x
       fn clampRamp(t, lo=0, hi=1) { let c = clamp(t,lo,hi) return c*c*(3-2*c) }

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
    transforms, mesh modifiers, anchor + verifiers + link/link_span; child scope; material/let don't leak. name param is reserved.
  - after instantiation, at, rot, scale, mirror, array, radial apply to the returned group (vertex modifiers do NOT).
  - recursion guard MAX_CALL_DEPTH=16 -> DslError with line/col. struct name cannot collide with fn name.

B3D v3: ANCHORS + B3D v4 ORIENTED ANCHORS (invisible named reference points; 0 triangles; non-rendering; nest in struct/group/scene)
  anchor <name> at:x,y,z [dir:nx,ny,nz] [up:ux,uy,uz]   # invisible named 3D reference on current node in LOCAL space (before at/rot/scale)
  - B3D v4 ORIENTED: optional dir + up direction vectors in node-local space. Defaults dir:0,1,0 up:0,0,1.
    REJECT zero-length dir/up with DslError. dir/up transform cleanly with at, rot, scale (incl. non-uniform), mirror, array, radial,
    and struct/group parent matrices, using the upper 3x3 normal/rotation transform, normalized. at uses full matrix4.
  - world position transforms accurately with at, rot, scale, mirror, array, radial, and struct nesting.
  - when a node is named (name:ident, group <name>, structCall name:/default name), it registers in a scoped nodeRefs map.
  - node.anchor resolves (node + anchor). node alone = world bbox center. node.a.b, struct child anchors step.post.top,
    and flattened step.post_top work. registered inside for loops on the CURRENT iteration.
  - PLACE anchors on PHYSICAL MESH EDGES (real contact surfaces) so verifiers + link/link_span catch blind math bugs.

B3D v4: ACTIVE KINEMATIC ASSEMBLY (link / link_span) — NO manual world offsets or Euler angles between coupled parts!
  link <sourceRef> to <targetRef> [align:none|opposite|parallel]    # default align:none
  - <sourceRef>: node.anchor | node.child.anchor (or bare node = implicit origin anchor dir:0,1,0 up:0,0,1).
    <targetRef>: node.anchor | node.child.anchor | at:x,y,z (+ bare node; at literal uses default orientation).
  - align:none (default): pure RIGID TRANSLATION so source anchor world pos == target anchor world pos (dist==0; no rotation).
  - align:opposite: minimal quaternion rotates source owner around its anchor so source.dir == -target.dir (aligns up if needed),
    then translates so anchor points coincide (dist==0).
  - align:parallel: source.dir == +target.dir, then translates so anchor points coincide (dist==0).
  - CRITICAL SUBTREE RULE: if <sourceRef> is a nested path like lantern.cap.top_socket, link transforms the OUTERMOST NAMED
    OWNER NODE IN THE CURRENT SCOPE (lantern), NOT the inner child cap. The inner child keeps its local transform and stays
    ATTACHED; it is NOT detached. (So link lantern.cap.top_socket to X moves the whole lantern.)
  - world-space rigid transform converted back to parent space; no re-parenting.
  link_span <barNode> from <refA> to <refB> [axis:x|y|z]     # default axis:y (cylinders/cones); explicit axis for boxes
  - <refA>/<refB>: node.anchor | node.child.anchor | at:x,y,z. Auto-centers bar at (A+B)/2 (accounting for non-centered local
    bbox: pos = mid - R'*(s'*localCenter)), orients local axis onto normalize(B-A) via minimal quaternion (NO manual yaw/pitch!),
    scales the axial dimension to ||B-A||. Rejects zero-length span ||B-A|| < 1e-6 with DslError. Bar node must not be refA/refB owner.

B3D v4: 4-PHASE DAG EXECUTION PIPELINE (zero cycles / over-constraints)
  Phase 1 interpret DSL + build geometry/anchors; capture concrete SceneNode refs at every link / link_span / verify_* / node-prop
    assert call site, per-iteration inside for loops (no global re-lookup).
  Phase 2 DAG assembly solver: directed graph (targetOwner -> sourceOwner for link; ownerA/ownerB -> barNode for link_span);
    TOPOLOGICAL sort. CYCLE (A -> B -> A) -> DslError with line/col. OVER-CONSTRAINT (same owner targeted by multiple links,
    or link + link_span on same node) -> DslError. Apply in topo order; recompute world matrices; chained assemblies
    (crown -> hang_rod -> lantern) propagate; an upstream move of 0.001 pulls downstream children.
  Phase 3 contracts: run ALL assert + verify_* against FINAL settled world matrices (non-destructive).
  Phase 4 output SceneNode[] / render / .GLB.

B3D v3 + v4: DEDICATED SPATIAL / COHERENCE VERIFIERS (non-destructive contracts; 0 triangles; nest in struct/group/scene scope; scene keyword)
  assert <expr>                                   # fails if truthiness (evalExpr !== 0) is false
  verify_touch <refA> <refB> [tol:expr]           # 3D Euclidean distance <= tol (default 0.02). ref = node.anchor | at:x,y,z | node (bbox center)
  verify_seated <topNode> <baseNode> [tol:expr]   # |top.worldMinY - base.worldMaxY| <= tol (default 0.03) AND XZ overlap
  verify_grounded <node> [tol:expr]               # |node.worldMinY| <= tol (default 0.03)
  verify_apart <nodeA> <nodeB> [min:expr]         # AABB signed separation/clearance >= min (default 0; B3D v3)
  B3D v4 COHERENCE VERIFIERS:
  verify_manifold <node>                          # zero NaN verts + zero degenerate tris (area<1e-10) + CLOSED watertight (every
                                                  # undirected edge shared by 2 faces, 1e-5 quantized positions; skips collapsed
                                                  # pole tris e.g. LatheGeometry poles; rejects 0 valid tris) + POSITIVE signed
                                                  # tetrahedron volume V>0 (catches inverted/inside-out lathe; paper-thin culled walls)
  verify_connected <groupOrScene> [tol:n]         # physical connectivity across meshes; scene keyword; default tol:0.03; connected if
                                                  # world AABBs / surfaces touch within tol OR linked via link/link_span; BFS from lowest/
                                                  # grounded root mesh(es); FAILS listing disconnected floating meshes
  verify_mesh_apart <nodeA> <nodeB> [min:n]       # EXACT surface-to-surface min distance (NOT AABB-only!); AABB pre-cull + vertex/triangle
                                                  # + triangle-triangle intersection; passed = !intersects && dist>=min (default 0);
                                                  # passes concentric non-touching rings/ribs; catches actual intersection; <5ms typical
  verify_inside <innerNode> <outerNode> [margin:n]# every world vertex of inner STRICTLY inside closed outer (3D ray-casting parity) AND
                                                  # >= margin from inner walls (default 0.01); FAILS if outer not closed/manifold
  verify_symmetric <nodeOrGroup> axis:x|y|z [tol:n]# reflect world verts across local symmetry plane axis=0 (or world origin 0 at top
                                                  # level / scene); nearest mirrored vert within tol (default 0.01); O(N) spatial hash
  verify_upright <node> [maxTilt:deg]             # angle between node world +Y and world +Y <= maxTilt (default 1.0 deg)
  verify_no_duplicates <groupOrScene> [tol:n]     # scene keyword; FAILS on stacked duplicate meshes (matching world center,
                                                  # dimensions, tri count within tol default 0.01; catches for i in 0..=N or mirror on 0)
  - at:x,y,z literal point refs allowed on verify_touch/verify_*. numeric tol/min/margin/maxTilt exprs.
  - evaluated in PHASE 3 after full scene + parent transforms + link/link_span settle; concrete node refs captured per statement/iteration
    (so reusing name:x inside for verifies every iteration independently). NO trait/impl.
  - BROWSER: NOT fatal; scene renders normally; failed contracts shown in a non-blocking contract/warning banner.
  - CLI: npm run inspect -- <file.b3d> prints contracts: P passed, F failed, lists every failed verifier with measured values + line,
    and exits with code 1 when F > 0 or on any DslError. NEW kinds are reported cleanly.

B3D v4: READ-ONLY NODE GEOMETRY PROPERTIES IN assert (Phase-3; world-space; subtree-inclusive)
  node.minX node.maxX node.minY node.maxY node.minZ node.maxZ   # world AABB
  node.width node.height node.depth                             # maxX-minX / maxY-minY / maxZ-minZ
  node.cx node.cy node.cz                                       # world AABB center
  node.tris                                                     # triangle count (subtree)
  e.g. assert crystal.width < glass_bell.width * 0.6   node.child.prop supported (e.g. lantern.cap.width).
  - PHASE-3 ONLY: concrete scene node captured at assert call site (per for iteration); read-only.
  - USING node.prop in Phase-1 let / for / primitive params / sculpt / anchor / mat / fn / point blocks -> clear DslError.
  - node props read FINAL world matrices produced by Phase-2 assembly (link/link_span applied first).

B3D v3 SAFETY CAPS (DslError before allocation; live 150ms debounce safe)
  MAX_LOOP_ITERS=256 per for; MAX_SCENE_NODES=1000 total; MAX_TOTAL_TRIS=300000 total; MAX_TRIS_PER_NODE=150000;
  MAX_CALL_DEPTH=16; MAX_FN_DEPTH=32; segment counts bounded; subdivide 1..3; tube degenerate-guard (>=2 distinct pts, non-zero length).
  B3D v4: zero-length anchor dir/up -> DslError; link_span len<1e-6 -> DslError; assembly cycle/over-constraint -> DslError;
    ln/log10 x<=0 -> DslError; remap in0==in1 -> DslError; pingpong len<=0 -> DslError.
  (note: mirror x/array/radial/transforms go on their own line after the node.)

CLI INSPECTOR
  npm run inspect -- <file.b3d>   # prints totals (nodes/verts/tris, any DslError), world-space bbox for each named node/group,
                                  # warns if any node drops below y=0 or any sculpt moved 0 vertices (out of range),
                                  # prints contracts: P passed, F failed + failed verifiers; exit 1 on DslError or F>0
  RECOMMENDED: place anchors on physical mesh edges + use link/link_span instead of hardcoded global offsets,
    add verify_manifold / verify_connected / verify_mesh_apart / verify_inside / verify_symmetric / verify_upright / verify_no_duplicates,
    and run \npm run inspect\ to catch ALL contract failures automatically.
  EXAMPLE v4 assembly (no manual offsets/Euler):
    struct Hook() { cylinder radius:0.02 height:0.1 name:body  anchor tip at:0,0.05,0 dir:0,1,0 }
    struct Ball() { sphere radius:0.06 name:ball  anchor seat at:0,0.06,0 dir:0,1,0 }
    Hook(name:hook)
    Ball(name:ball)
    link hook.tip to ball.seat align:opposite          # snap hook onto ball; no world math
    # or a strut: cylinder name:rod radius:0.01 height:1
    #            link_span rod from hook.body at:0,0,0 to ball.ball.at...   (auto mid + quat + axial scale)


===================== B3D v5.5 (Volumetric SDF Kernel + Dyntopo/Remesh + Sculpt Brushes + FK Chains) =====================
B3D v5.5 is 100% backward compatible with B3D v1..v5 (everything above keeps working; all 622 tests + 3 presets unchanged).
SAFETY (additive): MAX_SDF_VOXELS=400000 (flat Float32Array; pre-checked before allocation), MAX_STROKE_STEPS=128,
  MAX_TRIS_PER_NODE=150000, MAX_TOTAL_TRIS=300000 (unchanged); pure TS; no eval/new Function/Math.random/any; no WASM; no three-bvh-csg.

VOLUMETRIC SDF (create sdf; src/geometry/sdf.ts)
  create sdf [resolution:N | resolution:auto | voxelSize:s] [bounds:auto | minX,minY,minZ,maxX,maxY,maxZ] [padding:p]
             [smoothIters:n=3] [smooth:k=0] [blend:union|subtract|intersect] [material:...] [name:n] { ... }
    inside { ... }: let, if/else, bounded for, push, fn calls + immutable SDF composition/emission statements.
    default resolution:48; padding default 2*voxelSize + cumulative smooth margin (nested k summed); bounds:auto conservative AABB;
    resolution:auto picks the finest voxelSize whose padded grid stays <= 360000 samples (< MAX_SDF_VOXELS=400000);
    explicit oversized voxelSize/resolution still throws DslError referencing MAX_SDF_VOXELS.
    diagnostics (warnings): grid-boundary clipping (except explicit sd_plane cuts), disconnected surface islands, voxelSize > 0.85*smallest feature radius.
    sdf_intersect bounds = intersection of all bounded children (sd_plane ignored); sdfAABB(sd_plane) alone still needs bounds.
  PRIMITIVES (optional at:vec3|x,y,z / rot:rx,ry,rz / scale:s|vec3 or local coords; blend + smooth:k per-prim):
    sd_sphere center:vec3 radius:float
    sd_ellipsoid center:vec3 radii:vec3                      # exact Inigo Quilez ellipsoid bound (k1<1e-12 -> -min(r); p==c safe)
    sd_box center:vec3 size:vec3 [round:float]
    sd_capsule a:vec3 b:vec3 radius:float [radiusB:float]    # tapered round-cone (exact IQ sdRoundCone); a==b -> sphere; |r1-r2|>=|b-a| safe
    sd_torus center:vec3 major:float minor:float [axis:x|y|z]
    sd_cone a:vec3 b:vec3 rA:float rB:float                  # cone frustum (exact IQ sdCone)
    sd_plane point:vec3 normal:vec3                          # half-space for slicing (unbounded; needs bounds/other shapes)
    sd_chain points:list_of_vec3 radii:list_of_float|float [smooth:k]   # smooth tapered-capsule chain (uses fk_chain output!)
    sd_mesh <existingNodeRef> [offset:float]                 # exact signed distance to existing closed mesh TriangleBVH; organic blending
  CSG & SMOOTH BLENDING (nested combinator blocks OR sequential accumulator):
    sdf_union [smooth:k] { ... }        # k==0 exact min; k>0 smin(a,b,k)=min(a,b) - h^2 k/4, h=max(k-|a-b|,0)/k
    sdf_subtract [smooth:k] { base cut1 ... }   # first child minus rest; smooth subtract -smin(-d1,d2,k)
    sdf_intersect [smooth:k] { ... }            # smooth intersect -smin(-d1,-d2,k)
    sdf_displace strength:s scale:freq seed:n { ... }   # adds strength * valueNoise3(p*freq + seedOffset, seed)
    flat sequential primitives accumulate via sdf_union; smooth:k on create sdf; per-primitive blend + smooth.
  DUAL SURFACE NETS extraction: active cell min<=0 && max>0; edge crossings t=f_a/(f_a-f_b); average;
    1-2 normalized Newton steps p<-p - clamp(f/|grad|,±0.35h)*(grad/|grad|), skipped when |grad|<1e-3;
    strict cell-bounds clamp + monotonic acceptance (|f_new| <= |f|+1e-7); grad = central difference;
    dual quad per sign-changing edge; shorter diagonal with degeneracy fallback; outer-face clipping detection seals
    negative boundary samples to +1e-4 (no open boundary quads); consistent winding across manifold edges only;
    per-connected-component outward orientation (V>0 per island); weld; drop collapsed; Taubin λ=0.5 μ=-0.53 (smoothIters);
    analytical grad / welded normals; watertight outward indexed THREE.BufferGeometry; verify_manifold passes; standard MeshNode.

BLENDER DYNTOPO + REMESH (src/geometry/remesh.ts)
  remesh mode:isotropic targetLength:L [iterations:N=4] [project:true|false=true]    # Botsch-Kobbelt; mesh OR group
    split >4/3 L (midpoint); collapse <4/5 L iff 2-manifold link condition |N(u) ∩ N(v)| == 2 (never pinch/bowtie; preserve boundary);
    flip interior iff strictly decreases Σ|deg-6| (orientation-safe); tangential v'=v+α(I-nnᵀ)(c-v) + BVH projection to original TriangleBVH;
    live adjacency + aliveVert/aliveTri; MAX_TRIS_PER_NODE; recompute; verify_manifold.
  remesh mode:voxel voxelSize:s [smoothIters:N=3]    # Blender Voxel Remesh; mesh OR group; multi-mesh welding -> one unified watertight MeshNode;
    combined union SDF min_i signed; Dual Surface Nets + Taubin; MAX_SDF_VOXELS/MAX_TRIS_PER_NODE pre-checks.
  dyntopo enable:true|false [method:subdivide|collapse|subdivide_collapse=subdivide_collapse] [mode:constant|brush]
        [detail:0.05 | resolution:20]    # local adaptive refinement on sculpt/sculpt_curve/sculpt_stroke; dyntopo flood = Detail Flood Fill
    mode:constant L=detail (or 1/resolution); mode:brush L=detail*brushRadius; L>=1e-4; restrict triangles/edges dist<=radius*1.25;
    enforce link condition + MAX_TRIS_PER_NODE. dyntopo flood ≡ remesh mode:isotropic.
  SCULPTING LOOPS already compose (sculpt inside for; sculpt_stroke alias sculpt_curve).

SCULPT BRUSHES (mesh; keep push/pull/smooth/pinch identical)
  smooth iterations:n [mode:laplacian|taubin] [lambda:0.5] [mu:-0.53]    # default laplacian λ=0.5 (unchanged);
    taubin alternating +λ/μ per iteration on welded co-located adjacency; volume-preserving.
  sculpt mode:<...> at:vec3 radius:r strength:s falloff:smooth|linear [dir:vec3|dx,dy,dz] [symmetry:x|y|z]
    existing: push (-N), pull (+N), smooth (Laplacian), pinch (toward at).
    NEW Blender-style (snapshot; co-located groups; w=falloff; W=w*strength; N smooth group normal; n̄ weighted avg normal; c* weighted avg pos):
      draw      Δ = n̄ * W                                  # smooth clay buildup along average weighted surface normal
      inflate   Δ = N * W                                   # own smooth co-located normal; negative strength deflates
      clay      Δ = n̄ * (strength - s) * w ; s=n̄·(c-c*)     # toward offset plane c* + n̄*strength as w->1, decays to 0 as w->0
      crease    Δ = pinchDir*W + (-N)*W + lip ; lip=+N*0.25*W*4t(1-t)   # lateral pinch + deep inward carve + flanking lip
      flatten   Δ = n̄ * (-s) * clamp(W,0,1)                 # toward weighted local best-fit plane (c*,n̄)
      grab      Δ = dir * W                                 # requires dir; translate inside radius
      snake_hook Δ = dir * W + dyntopo refinement along stretched region   # like grab + adaptive refinement when dyntopo enabled
    symmetry:x|y|z mirrors brush across local x=0/y=0/z=0 in one statement (combined on snapshot).
  sculpt_curve mode:<brushMode> points:list_of_vec3 radius:r strength:s [falloff] [steps:N] [symmetry:x|y|z]
    (alias sculpt_stroke): CatmullRomCurve3 through points (>=2 vec3 else DslError); steps default
      max(12, ceil(curveLen/(radius*0.35))) cap MAX_STROKE_STEPS=128; each sample projected onto mesh TriangleBVH
      (closestPointOnTriangleBvh); local tangent dir for crease/grab/snake_hook; dyntopo refine + brush; total moved in SculptRecord.
  sculpt moved 0 warning when 0; total moved recorded in SculptRecord.moved.

FORWARD-KINEMATIC CHAINS (fk_chain builtin in expr.ts)
  fk_chain(origin:vec3, dir:vec3, up:vec3, lengths:list, pitchDegs:list, yawDegs:list, [rollDegs:list]) -> list
    returns list of vec3 [J0..Jk], len=lengths.length+1, J0==origin; matching list lengths; nonzero dir/up; reject collinear dir||up;
    orthonormal right-handed frame (fwd=local+Z,right=local+X,up=local+Y); per segment pitch(about right)->yaw(about up)->roll(about fwd)
    degrees; J_{i+1}=J_i + fwd' * lengths[i]; quaternion propagation + re-orthonormalization (no Euler accumulation); pure;
    feeds sd_chain, tube, create loft, sculpt_curve. (degrees trig; not shadowable; fn name 'fk_chain' rejected.)
B3D v5.6e (SDF hardening + Organic Remesh/Sculpt + Coherence Verifiers + Kinematics; additive, keeps all v1..v5.5)
  REMESH / SCULPT HARDENING:
    remesh mode:voxel voxelSize:s smoothIters:n smooth:k        # smooth>0 smin-combines per-mesh signed distances + smoothK + padding 2s+k -> organic watertight weld
    sculpt mode:... clamp:true|false=true                       # per-group displacement capped to radius*0.75; pinch never overshoots at; clamp:false raw
    sculpt_curve mode:... accumulate:true|false=false clamp     # accumulate=false normalizes per-step strength by curve overlap
      overlap=min(steps,max(1,2*radius/max(1e-6,stepSpacing))); effStrength=strength/overlap; accumulate=true raw per-step strength
      base TriangleBVH built once when dyntopo disabled; samples projected onto it; closestTriangleOnBvh O(log T); zero-length curve -> DslError
    sculpt mode:crease with dir / sculpt_curve: pinch perpendicular to stroke tangent (projected out), not sliding along it
    collapseEdge anti-inversion/quality guard; dyntopo seam-safe welding (1e-5); sculpt snapshot stays watertight (verify_manifold passes)
  ORGANIC COHERENCE VERIFIERS (Phase-3; 0 triangles; scene + group + node refs):
    verify_single_component <node>            # each leaf mesh exactly 1 connected component (1e-5 quantized); fails listing extra islands centroids+triCounts
    verify_no_self_intersect <node>           # BVH broadphase + triTriIntersect; skips shared-vertex + collapsed poles; fails with first (x,y,z)
    verify_manifold adds at (x,y,z) defectCenter + defectBBox + openEdges/nonManifoldEdges/degenerateTris/componentCount; collapsed poles not defects
  NEW SDF COMBINATORS inside create sdf (NOT top-level keywords; 0 or >1 children -> union; thickness>0):
    sdf_mirror axis:x|y|z [smooth:k] { ... }  # smin(child(p), child(reflect(p,axis)), k); AABB mirror+union+k
    sdf_shell thickness:t { ... }             # abs(child)-t; AABB expand t; minFeature min(child,t)
    sdf_round radius:r { ... }                # child - r; AABB expand max(0,r)
    sdf_offset amount:r { ... }               # child - r; AABB expand max(0,r)
    sd_curve points:list_of_vec3 radii:list_of_float|float [samples:N=24] [smooth:k=0]
      # CatmullRomCurve3 spline (>=2 finite pts, finite radii non-empty, samples>=2 <=128); interpolated radii -> smooth capsule-chain
  KINEMATICS (unshadowable; not shadowable by fn):
    segment_rot(a:vec3, b:vec3, [up:vec3]) -> vec3   # minimal XYZ-Euler degrees mapping local +Y->normalize(b-a); up aligns local +Z;
      # |b-a|>=1e-9; up nonzero + non-collinear -> else DslError
    fk_frames(origin,dir,up,lengths,pitchDegs,yawDegs,[rollDegs]) -> list
      # k+1 frames; each list of 4 vec3 [pos, fwd(+Z), up(+Y), right(+X)]; shares fk_chain quaternion propagation; matching list lengths

ERRORS: syntax/semantic errors carry exact 1-based line + col. Output valid B3D only.
`;
