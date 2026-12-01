/** Three rich starter B3D models. */
export interface Preset { name: string; code: string; }

export const PRESETS: Preset[] = [
  {
    name: '1. Sculpted Organic Bust/Rock',
    code: `# Sculpted organic rock/bust: high-res + sculpt + displace + smooth
mat rock color:#8a7f72 roughness:0.95 metalness:0.02
material rock

let r = 1.0

sphere radius:r widthSegments:96 heightSegments:64
  subdivide level:1
  sculpt mode:pull at:0.0,0.4,0.2 radius:0.9 strength:0.25 falloff:smooth
  sculpt mode:pinch at:0.0,1.1,0.0 radius:0.5 strength:0.18 falloff:smooth
  sculpt mode:push at:0.7,0.2,0.3 radius:0.5 strength:0.15 falloff:smooth
  sculpt mode:push at:-0.7,0.2,0.3 radius:0.5 strength:0.15 falloff:smooth
  displace strength:0.06 scale:2.2 seed:7
  smooth iterations:1
  scale 1.0,1.25,0.9
`,
  },
  {
    name: '2. Stylized Low-Poly Sword',
    code: `# Stylized low-poly sword: groups, extrude, mirror, radial pommel
mat steel color:#b9c4cf roughness:0.35 metalness:0.9
mat grip color:#3a2a1a roughness:0.85 metalness:0.0
mat gold color:#d8b24a roughness:0.4 metalness:0.8

group sword {
  # blade: low-res extruded diamond profile
  material steel
  extrude depth:0.12 bevel:0.02 bevelSegments:1 {
    point 0 1.4
    point 0.12 0.2
    point 0 -0.1
    point -0.12 0.2
  }
  at 0 0.9 0
  scale 1 1 1

  # crossguard
  material gold
  box width:1.1 height:0.12 depth:0.18 widthSegments:1 heightSegments:1 depthSegments:1
    at 0 0.1 0

  # grip
  material grip
  cylinder radiusTop:0.07 radiusBottom:0.08 height:0.45 radialSegments:16
    at 0 -0.18 0

  # pommel with radial detail
  material gold
  sphere radius:0.12 widthSegments:12 heightSegments:8
    at 0 -0.45 0
  box size:0.05
    at 0.12 -0.45 0
    radial count:4 axis:y
}
`,
  },
  {
    name: '3. Twisted Architectural Column',
    code: `# Twisted architectural column: subdivide + twist + bevel base + radial capitals
mat marble color:#e8e4dc roughness:0.6 metalness:0.05
material marble

let h = 3.0
let r = 0.45

group column {
  # twisted shaft
  cylinder radiusTop:r radiusBottom:r height:h radialSegments:48 heightSegments:24
    at 0,h/2,0
    subdivide level:1
    deform type:twist axis:y amount:120
    smooth iterations:1

  # beveled base
  extrude depth:0.4 bevel:0.05 bevelSegments:2 {
    point -0.6 -0.6
    point 0.6 -0.6
    point 0.6 0.6
    point -0.6 0.6
  }
  at 0 0.2 0

  # radial capital ring
  torus radius:0.55 tube:0.06 radialSegments:24 tubularSegments:32
    at 0,h,0
    rot 90 0 0
    radial count:8 axis:y
}
`,
  },
];
