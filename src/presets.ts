/** B3D v5 museum-quality default showcases. */
export interface Preset { name: string; code: string; }

export const PRESETS: Preset[] = [
  // ===================== 1. Pointed Tubular Lightbulb (Ampolla tubular con punta) =====================
  {
    name: 'Pointed Tubular Lightbulb',
    code: `# B3D v5 — Pointed Tubular Lightbulb (Ampolla tubular con punta)
# create surface + vec3 + bezier3 closed outward-manifold glass (opacity:0.30) tapering to a fine tip,
# threaded metal Edison screw base (create surface helical thread!), emissive spiral tungsten filament
# (tube + link_span support leads) on a clean socket. <50k tris; verify_manifold out-of-the-box.

mat glass color:#e8f0f5 opacity:0.30 roughness:0.05 metalness:0.0
mat metal color:#b9c4cf roughness:0.35 metalness:0.9
mat socket color:#333842 roughness:0.6 metalness:0.7
mat filament color:#ffd9a0 emissive:#ffb060 emissiveIntensity:4 roughness:0.3 metalness:0.1

let rBulb = 0.42
let hTube = 1.35
let baseY = 0.62

# glass body radius profile along v in [0,1]: smooth base -> sleek taper -> fine pointed tip (r->0)
fn rprofile(v: float): float {
  let body = rBulb * smoothstep(0, 0.10, v) * (1 - 0.18 * v)
  let tip = smoothstep(0.72, 1.0, v)
  return body * (1 - tip) + 0.001 * tip
}

# pointed-tube spine (bezier3 vec3 overload) tapering up to a fine glass tip
fn spine(v: float): vec3 {
  return bezier3(vec3(0, 0, 0), vec3(0, hTube * 0.42, 0), vec3(0, hTube * 0.78, 0), vec3(0, hTube, 0), v)
}

# --- closed outward-manifold frosted/clear glass ampoule ---
create surface uSegs:40 vSegs:36 uClosed:true capStart:true capEnd:true material:glass name:glass {
  let a = u * 360
  let r = rprofile(v)
  let s = spine(v)
  return vec3(cos(a) * r, baseY + s.y, sin(a) * r)
}
verify_manifold glass

# --- threaded metal Edison screw base: true 3D helix on a tapered core, closed, caps ---
let nTurns = 4
let screwR = 0.30
let threadAmp = 0.035
let screwY0 = 0.0
let screwH = 0.60

create surface uSegs:32 vSegs:64 uClosed:true capStart:true capEnd:true material:metal name:screw_base {
  let a = u * 360
  # TRUE helical screw: 1 thread start per u revolution advancing nTurns along v
  let threaded = sin(360 * u - 360 * nTurns * v)
  let coreR = screwR * (1.0 - 0.10 * v)
  let r = coreR + threadAmp * threaded
  let y = screwY0 + v * screwH
  return vec3(cos(a) * r, y, sin(a) * r)
}
verify_manifold screw_base

# --- clean socket (molded socket + collar; lathe) ---
material socket
lathe segments:32 name:socket {
  point 0,0
  point 0.34,0
  point 0.34,0.10
  point 0.30,0.12
  point 0.30,0.52
  point 0.33,0.54
  point 0.33,0.60
  point 0.26,0.60
  point 0.26,0.12
  point 0.0,0.12
}
anchor tip at:0,0.12,0

# --- emissive spiral tungsten filament (tube) inside the glass, on socket ---
let filTurns = 7
let filR = 0.16
let filY0 = baseY + 0.28
let filH = hTube * 0.62

material filament
tube radius:0.018 radiusEnd:0.012 radialSegments:8 tubularSegments:96 name:filament {
  for i in 0..96 {
    let t = i / 96
    let a = t * 360 * filTurns
    point vec3(cos(a) * filR, filY0 + t * filH, sin(a) * filR)
  }
}

# support leads down to the socket (link_span); connectivity
cylinder radius:0.012 height:0.3 name:lead1
link_span lead1 from at:filR,filY0,0 to socket.tip

verify_manifold glass
verify_manifold screw_base
verify_connected scene
`,
  },

  // ===================== 2. Fluted Classical Column & Pinned Arch =====================
  {
    name: 'Fluted Classical Column & Pinned Arch',
    code: `# B3D v5 — Fluted Classical Column & Pinned Arch (Columna estriada/acanalada + arco bi-anclado)
# create surface + vec3 + int/float sharp authentic concave classical flutes on a tapered marble shaft
# (zero sculpt artifacts), molded lathe plinth + flared capital, twin pier,
# arch_span shape:semicircle pin:structure between elevated piers, pin:ground on ground(...) arches.

mat marble color:#e8e4dc roughness:0.6 metalness:0.05

let shaftH = 3.0
let rBot = 0.46
let rTop = 0.38
let nFlutes: int = 20
let fluteDepth = 0.055
let entasis = 0.02
let baseY = 0.32

# classical entasis + concave semicircular flutes; sharp periodic (no sculpt/smooth)
fn shaftRadius(v: float, u: float): float {
  let rshaft = rTop + (rBot - rTop) * v + entasis * sin(v * 180)
  let groove = 0.5 + 0.5 * cos(nFlutes * 360 * u)          # 1 at ridge, 0 in concave groove
  let flute = 1 - groove                                    # concave depth
  return rshaft - fluteDepth * flute
}

struct FlutedColumn(height = shaftH, r0 = rBot, r1 = rTop) {
  # molded lathe plinth
  material marble
  lathe segments:40 name:plinth {
    point 0,0
    point r0 + 0.18,0
    point r0 + 0.18,0.10
    point r0 + 0.22,0.12
    point r0 + 0.22,0.20
    point r0 + 0.10,0.24
    point r0 + 0.08,0.24
    point r0 + 0.08,0.32
    point r0 + 0.10,0.34
    point r0,0.34
  }
  # sharp fluted tapered shaft on top of plinth
  create surface uSegs:nFlutes * 4 vSegs:48 uClosed:true capStart:true capEnd:true material:marble name:shaft {
    let a = u * 360
    let r = shaftRadius(v, u)
    let y = baseY + 0.34 + v * height
    return vec3(cos(a) * r, y, sin(a) * r)
  }
  verify_manifold shaft
  # flared capital
  lathe segments:40 name:capital {
    point r1,0
    point r1,0.06
    point r1 + 0.10,0.10
    point r1 + 0.16,0.18
    point r1 + 0.20,0.24
    point r1 + 0.24,0.30
    point r1 + 0.26,0.34
    point 0,0.34
  }
  at 0,baseY + 0.34 + height,0
  # elevated top anchor for pinned arch (pin:structure; NOT pin:ground since top is y > 0)
  anchor t at:0,0.34,0
}

FlutedColumn(name:pierA)
at -1.6,0,0

FlutedColumn(name:pierB)
at 1.6,0,0

# twin pier arch pinned between elevated piers: pin:structure (NOT pin:ground; pier tops are y > 0)
material marble
arch_span shape:semicircle pin:structure radius:0.10 segments:48 radialSegments:12
  from pierA.capital.t to pierB.capital.t name:pinned_arch

# an additional arch pinned ground -> ground uses pin:ground on ground(...) endpoints
material marble
arch_span shape:semicircle pin:ground radius:0.09 segments:40 from ground(-1.6,0) to ground(1.6,0) name:ground_arch

verify_connected scene
`,
  },

  // ===================== 3. Organic Intertwined Pipes =====================
  {
    name: 'Organic Intertwined Pipes',
    code: `# B3D v5 — Organic Intertwined Pipes (Tuberías orgánicas)
# create loft + create surface + vec3 + list + bezier3 + link flared manifold collars
# + arch_span arches pinned from ground(...) to ground(...) pin:ground.
mat metal color:#9aa4b0 roughness:0.32 metalness:0.92
mat bio color:#1ad1b0 emissive:#0aa890 emissiveIntensity:2.4 roughness:0.3 metalness:0.4

let N = 12

# helper: a ring of N points around center c radius r at height y, twisted
fn ringpts(c: vec3, r: float, y: float, twist: float): list {
  let pts: list = []
  for i in 0..N - 1 {
    let a = i * 360 / N + twist
    push pts vec3(c.x + cos(a) * r, y, c.z + sin(a) * r)
  }
  return pts
}

# fluid variable-radius organic piping: loft with bezier3-driven variable radius
material metal
create loft uClosed:true capStart:true capEnd:true material:metal name:pipeA {
  for k in 0..24 {
    let t = k / 24
    let center = bezier3(vec3(0,0,0), vec3(1.2,1.0,0.4), vec3(2.2,1.4,-0.6), vec3(3.2,2.2,0.2), t)
    let r = 0.22 + 0.10 * sin(t * 360) + 0.06 * sin(t * 720 + 30)
    ring ringpts(center, r, center.y, t * 180)
  }
}
verify_manifold pipeA

# bio-luminescent companion pipe
material bio
create loft uClosed:true capStart:true capEnd:true material:bio name:pipeB {
  for k in 0..24 {
    let t = k / 24
    let center = bezier3(vec3(0.3,2.4,0.5), vec3(1.0,1.2,1.4), vec3(2.0,2.6,-0.4), vec3(3.0,1.0,0.6), t)
    let r = 0.16 + 0.08 * sin(t * 360 + 90)
    ring ringpts(center, r, center.y, -t * 150)
  }
}
verify_manifold pipeB

# flared manifold collars (create surface) linked to pipes
material metal
create surface uSegs:24 vSegs:8 uClosed:true capStart:true capEnd:true material:metal name:collarA {
  let a = u * 360
  let r = 0.30 + 0.14 * smoothstep(0,1,v) * smoothstep(1,0,v) + 0.24
  return vec3(cos(a) * r, v * 0.3, sin(a) * r)
}
verify_manifold collarA
anchor t at:0,0.15,0
link collarA.t to pipeA
link pipeB to pipeA

# organic arches pinned ground -> ground (pin:ground)
material metal
arch_span shape:catenary pin:ground radius:0.08 segments:32 from ground(0,0) to ground(3.2,0) name:arch1
arch_span shape:semicircle pin:ground radius:0.08 segments:32 from ground(0.3,2.4) to ground(3.0,1.0) name:arch2

verify_connected pipeA
`,
  },
];
