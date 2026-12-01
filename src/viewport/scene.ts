import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { GroupNode, MaterialSpec, MeshNode, SceneNode } from '../dsl/interpreter';
import { triangleCount } from '../geometry/modifiers';

const BG = 0x2b2b2b;

export interface RenderStats { verts: number; tris: number; }

export class Viewport {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private readonly root = new THREE.Group();
  private readonly grid: THREE.GridHelper;
  private readonly axes: THREE.AxesHelper;
  private readonly owned: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private previousNodes: SceneNode[] = [];
  private wireframe = false;
  private raf = 0;
  private readonly defaultCam = new THREE.Vector3(3, 2, 3);
  private readonly defaultTarget = new THREE.Vector3(0, 0, 0);
  private lastStats: RenderStats = { verts: 0, tris: 0 };

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(BG, 1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BG);

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    this.camera.position.copy(this.defaultCam);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.copy(this.defaultTarget);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.update();

    this.scene.add(this.root);

    // grid floor
    this.grid = new THREE.GridHelper(20, 20, 0x4a4a4a, 0x383838);
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.6;
    this.scene.add(this.grid);

    // RGB axis indicator
    this.axes = new THREE.AxesHelper(1.5);
    this.scene.add(this.axes);

    this.setupLights();
    this.resize();

    window.addEventListener('resize', this.resize);
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(canvas.parentElement ?? canvas);
    this.resizeObserver = ro;

    this.loop();
  }

  private resizeObserver: ResizeObserver | null = null;

  private setupLights(): void {
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0.55);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(5, 8, 6);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.near = 0.5; key.shadow.camera.far = 50;
    key.shadow.camera.left = -10; key.shadow.camera.right = 10;
    key.shadow.camera.top = 10; key.shadow.camera.bottom = -10;
    key.shadow.bias = -0.0005;
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0xffffff, 0.5);
    fill.position.set(-6, 3, -2);
    this.scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffffff, 0.6);
    rim.position.set(-2, 4, -6);
    this.scene.add(rim);
  }

  /** Rebuild scene from SceneNode[]; disposes previous; preserves camera. */
  rebuild(nodes: SceneNode[]): RenderStats {
    this.clearRoot();
    // dispose previously-owned source geometries + materials
    this.disposeOwned();
    this.disposeSourceNodes(this.previousNodes);
    this.previousNodes = nodes;

    let verts = 0; let tris = 0;
    for (const n of nodes) {
      const obj = this.buildObject(n, null);
      this.root.add(obj);
    }
    // count from source geometry
    const acc = (n: SceneNode): void => {
      if (n.kind === 'mesh') { verts += n.geometry.getAttribute('position')?.count ?? 0; tris += triangleCount(n.geometry); }
      if (n.kind === 'group') n.children.forEach(acc);
    };
    nodes.forEach(acc);

    // shadow ground receiver
    this.ensureGround();
    this.applyWireframe();
    this.lastStats = { verts, tris };
    return this.lastStats;
  }

  private ground: THREE.Mesh | null = null;
  private ensureGround(): void {
    if (this.ground) return;
    const geo = new THREE.PlaneGeometry(40, 40);
    const mat = new THREE.ShadowMaterial({ opacity: 0.25 });
    const m = new THREE.Mesh(geo, mat);
    m.rotation.x = -Math.PI / 2;
    m.position.y = -0.001;
    m.receiveShadow = true;
    this.scene.add(m);
    this.ground = m;
  }

  private buildObject(n: SceneNode, _parent: THREE.Object3D | null): THREE.Object3D {
    if (n.kind === 'mesh') {
      const mat = makeStandardMaterial(n.material);
      this.ownedMaterials.push(mat);
      const mesh = new THREE.Mesh(n.geometry, mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(n.matrix);
      mesh.castShadow = true; mesh.receiveShadow = true;
      return mesh;
    }
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.copy(n.matrix);
    for (const c of n.children) group.add(this.buildObject(c, group));
    return group;
  }

  private clearRoot(): void {
    while (this.root.children.length) this.root.remove(this.root.children[0]!);
  }

  private disposeOwned(): void {
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedMaterials.length = 0;
    for (const g of this.owned) g.dispose();
    this.owned.length = 0;
  }

  private disposeSourceNodes(nodes: SceneNode[]): void {
    for (const n of nodes) {
      if (n.kind === 'mesh') n.geometry.dispose();
      else this.disposeSourceNodes(n.children);
    }
  }

  setWireframe(on: boolean): void { this.wireframe = on; this.applyWireframe(); }
  private applyWireframe(): void {
    this.root.traverse((o) => { const m = (o as THREE.Mesh).material; if (m) (Array.isArray(m) ? m : [m]).forEach((mm) => { (mm as THREE.MeshStandardMaterial).wireframe = this.wireframe; }); });
  }
  setGrid(on: boolean): void { this.grid.visible = on; this.axes.visible = on; }
  resetCamera(): void { this.camera.position.copy(this.defaultCam); this.controls.target.copy(this.defaultTarget); this.controls.update(); }
  getStats(): RenderStats { return this.lastStats; }

  /** Export current model as binary GLB. */
  async exportGLB(filename = 'model.glb'): Promise<void> {
    const exporter = new GLTFExporter();
    const data = await new Promise<ArrayBuffer | object>((resolve, reject) => {
      exporter.parse(this.root, (result) => resolve(result as ArrayBuffer | object), (err) => reject(err), { binary: true, onlyVisible: true });
    });
    let blob: Blob;
    if (data instanceof ArrayBuffer) blob = new Blob([data], { type: 'model/gltf-binary' });
    else blob = new Blob([JSON.stringify(data)], { type: 'model/gltf+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private resize = (): void => {
    const el = this.canvas.parentElement ?? this.canvas;
    const w = Math.max(1, el.clientWidth); const h = Math.max(1, el.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  };

  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  dispose(): void {
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.resize);
    this.resizeObserver?.disconnect();
    this.clearRoot();
    this.disposeOwned();
    this.disposeSourceNodes(this.previousNodes);
    this.grid.geometry.dispose(); (this.grid.material as THREE.Material).dispose();
    this.axes.dispose();
    if (this.ground) { this.ground.geometry.dispose(); (this.ground.material as THREE.Material).dispose(); }
    this.controls.dispose();
    this.renderer.dispose();
  }
}


/** B3D v3: build a THREE.MeshStandardMaterial from a MaterialSpec (opacity + emissive). */
export function makeStandardMaterial(spec: MaterialSpec): THREE.MeshStandardMaterial {
  const opacity = spec.opacity ?? 1;
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(spec.color),
    roughness: spec.roughness,
    metalness: spec.metalness,
    // B3D v3 optical properties
    opacity,
    transparent: opacity < 1,
    depthWrite: opacity >= 1,
    emissive: new THREE.Color(spec.emissive ?? '#000000'),
    emissiveIntensity: spec.emissiveIntensity ?? (spec.emissive ? 1 : 0),
  });
}

// re-export for completeness
export type { MaterialSpec, MeshNode, GroupNode };
