// Framework-free three.js engine for the Certus trust scene ("the neighbourhood at night").
// Everything is built from geometry. No postprocessing, no shadow maps, no textures.
import * as THREE from 'three';
import type { SceneNode, ScenePulse, TrustSceneProps } from './types';
import { PLOT_TOP, hash32, layout, rng, type ClusterL, type HouseL, type Layout } from './layout';
import { ARC_FS, ARC_VS, BEAM_FS, BEAM_VS, GLOW_FS, GLOW_VS, GROUND_FS, GROUND_VS } from './shaders';

export type EngineOptions = { onUnavailable?: () => void };
export type Engine = { update(props: TrustSceneProps): void; resize(): void; dispose(): void };

const MINT = new THREE.Color('#2FD6A3');
const WARM = new THREE.Color('#FFC266');
const EMBER = new THREE.Color('#FF9A52');
const ALERT = new THREE.Color('#FF7B7B');
const FOG = '#06100E';
const RELAY_Y = 11.5;
const RELAY_R = 5.4;
const GATE_TOP = 4.75;
const FOV = 34;
const MAX_PACKETS = 96;
const PER_LANE = 2;
const ENTRY = 1.25;
const CLIENTS = [new THREE.Vector3(-36, 27, -22), new THREE.Vector3(32, 29, -28), new THREE.Vector3(4, 31, -48)];
const BODY = ['#3a7064', '#3f6e78', '#47705a', '#385d73', '#5a7561'].map((c) => new THREE.Color(c));
const ROOF = ['#1b8269', '#2f73a0', '#a2573d', '#23767f'].map((c) => new THREE.Color(c));
const LEAF = ['#1a6a54', '#22795f', '#145846'].map((c) => new THREE.Color(c));
const WIN_OFF = new THREE.Color('#1a3a32');

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeOut = (x: number) => 1 - Math.pow(1 - clamp01(x), 3);

const Q = new THREE.Quaternion();
const E = new THREE.Euler();
const mat = (x: number, y: number, z: number, sx = 1, sy = 1, sz = 1, ry = 0, rx = 0) =>
  new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), Q.clone().setFromEuler(E.set(rx, ry, 0)), new THREE.Vector3(sx, sy, sz));

// ---------- instancing helpers ----------

class Batch {
  m: THREE.Matrix4[] = [];
  c: THREE.Color[] = [];
  mesh: THREE.InstancedMesh | null = null;
  dirtyM = false;
  dirtyC = false;
  add(local: THREE.Matrix4, color: THREE.Color) {
    this.m.push(local);
    this.c.push(color.clone());
    return this.m.length - 1;
  }
  build(geo: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D) {
    if (!this.m.length) return;
    const mesh = (this.mesh = new THREE.InstancedMesh(geo, material, this.m.length));
    this.m.forEach((m, i) => {
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, this.c[i]);
    });
    mesh.frustumCulled = false;
    parent.add(mesh);
  }
  setColor(i: number, c: THREE.Color) {
    this.c[i].copy(c);
    this.mesh?.setColorAt(i, c);
    this.dirtyC = true;
  }
  flush() {
    if (!this.mesh) return;
    if (this.dirtyM) this.mesh.instanceMatrix.needsUpdate = true;
    if (this.dirtyC && this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.dirtyM = this.dirtyC = false;
  }
}

class Glow {
  n = 0;
  pos: number[] = [];
  size: number[] = [];
  col: number[] = [];
  phase: number[] = [];
  geo = new THREE.BufferGeometry();
  points: THREE.Points | null = null;
  add(x: number, y: number, z: number, size: number, c: THREE.Color, a: number) {
    this.pos.push(x, y, z);
    this.size.push(size);
    this.col.push(c.r, c.g, c.b, a);
    this.phase.push(Math.random());
    return this.n++;
  }
  build(material: THREE.ShaderMaterial, parent: THREE.Object3D) {
    if (!this.n) return;
    this.geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(this.size), 1));
    this.geo.setAttribute('aCol', new THREE.BufferAttribute(new Float32Array(this.col), 4).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aPhase', new THREE.BufferAttribute(new Float32Array(this.phase), 1));
    this.points = new THREE.Points(this.geo, material);
    this.points.frustumCulled = false;
    parent.add(this.points);
  }
  move(i: number, v: THREE.Vector3) {
    const a = this.geo.getAttribute('position');
    if (a) {
      (a.array as Float32Array).set([v.x, v.y, v.z], i * 3);
      a.needsUpdate = true;
    }
  }
  setCol(i: number, c: THREE.Color, a: number, k = 1) {
    const at = this.geo.getAttribute('aCol');
    if (at) {
      (at.array as Float32Array).set([c.r * k, c.g * k, c.b * k, a], i * 4);
      at.needsUpdate = true;
    }
  }
}

type Part = { b: Batch; i: number; local: THREE.Matrix4; bob?: boolean; glow?: { g: Glow; i: number; at: THREE.Vector3 } };
type Entity = { node: SceneNode; hover: number; anchor: THREE.Vector3; prio: number; apply: (e: Entity, t: number) => void };

type Owner = {
  x: number;
  y: number;
  z: number;
  rot: number;
  delay: number;
  born: number;
  lift: number;
  riseP: number;
  parts: Part[];
  ent?: Entity;
  bodyIdx?: number;
  bodyCol?: THREE.Color;
  bobPhase: number;
  M: THREE.Matrix4;
  lastSig: string;
  /** Finished rising and nothing moves it: skip until hover lifts it. */
  settled: boolean;
  lockCol?: { i: number; base: THREE.Color };
};

type GateObj = {
  id: string;
  group: THREE.Group;
  pivot: THREE.Group;
  ring: THREE.Mesh;
  dome: THREE.Mesh;
  beacon: THREE.Mesh;
  tower: THREE.MeshLambertMaterial;
  ringMat: THREE.MeshBasicMaterial;
  domeMat: THREE.MeshBasicMaterial;
  beaconMat: THREE.MeshBasicMaterial;
  haloIdx: number;
  enabled: boolean;
  x: number;
  z: number;
  born: number;
  delay: number;
  ent: Entity;
  flash: number;
};

type Arc = { v0: number; vN: number; rgb: [number, number, number]; a: number; gw?: string; res?: string };
type Lane = { pts: THREE.Vector3[]; cum: number[]; total: number; gw?: string; res?: string };
type Pkt = { lane: Lane; s: number; speed: number; state: 0 | 1 | 3; burstAt: number; until: number; seed: number };

type Data = {
  group: THREE.Group;
  geos: THREE.BufferGeometry[];
  mats: THREE.Material[];
  batches: Batch[];
  glows: Glow[];
  owners: Owner[];
  gates: Map<string, GateObj>;
  ents: Map<string, Entity>;
  proxies: THREE.Mesh[];
  arcs: Arc[];
  arcMesh: THREE.Mesh | null;
  lanes: Lane[];
  pkts: Pkt[];
  core: THREE.InstancedMesh | null;
  halo: Glow | null;
  flickers: { b: Batch; i: number; base: THREE.Color; phase: number }[];
  crystal: THREE.Group | null;
  crystalEnt: Entity | null;
  ids: Set<string>;
  layout: Layout;
  plots: { mesh: THREE.Mesh; border: THREE.MeshBasicMaterial; mat: THREE.MeshLambertMaterial; ent?: Entity }[];
};

// ---------- ambient data ----------

const AMBIENT = (() => {
  const nodes: SceneNode[] = [
    { id: 'a-net', kind: 'network', label: '' },
    { id: 'a-gw', kind: 'connector', label: '', enabled: true },
  ];
  const edges = [{ from: 'a-net', to: 'a-gw', live: true }];
  for (let i = 0; i < 9; i++) {
    nodes.push({ id: `a-r${i}`, kind: 'resource', label: '' });
    edges.push({ from: 'a-gw', to: `a-r${i}`, live: true });
  }
  return { nodes, edges };
})();

// ---------- the engine ----------

export function create(container: HTMLElement, opts: EngineOptions = {}): Engine {
  const noop: Engine = { update() {}, resize() {}, dispose() {} };
  let unavailableSent = false;
  const unavailable = () => {
    if (unavailableSent) return;
    unavailableSent = true;
    opts.onUnavailable?.();
  };

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'default' });
  } catch {
    unavailable();
    return noop;
  }
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:pan-y;outline:none';
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.setClearColor(0x000000, 0);
  container.appendChild(canvas);

  const label = document.createElement('div');
  label.setAttribute('aria-hidden', 'true');
  label.style.cssText =
    'position:absolute;left:0;top:0;pointer-events:none;opacity:0;transition:opacity .12s;white-space:nowrap;' +
    'padding:6px 10px;border-radius:8px;background:rgba(6,16,14,.88);border:1px solid rgba(47,214,163,.45);' +
    'color:#d9fff0;font:500 12px/1.35 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.45);z-index:2;will-change:transform';
  const labelA = document.createElement('div');
  const labelB = document.createElement('div');
  labelA.style.fontWeight = '600';
  labelB.style.cssText = 'color:#8fc9b6;font-size:11px';
  label.append(labelA, labelB);
  container.appendChild(label);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(FOG, 30, 90);
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.5, 400);
  scene.add(new THREE.HemisphereLight(0x8fe0cb, 0x10201c, 1.45));
  const moon = new THREE.DirectionalLight(0xbfe6ff, 0.95);
  moon.position.set(-14, 26, 10);
  scene.add(moon);
  const relayLight = new THREE.PointLight(0x2fd6a3, 55, 38, 1.6);
  relayLight.position.set(0, RELAY_Y - 1, 0);
  scene.add(relayLight);

  // ----- shared resources (freed in dispose) -----
  const shared: { g: THREE.BufferGeometry[]; m: THREE.Material[] } = { g: [], m: [] };
  const G = <T extends THREE.BufferGeometry>(g: T) => (shared.g.push(g), g);
  const M = <T extends THREE.Material>(m: T) => (shared.m.push(m), m);

  const boxGeo = G(new THREE.BoxGeometry(1, 1, 1));
  const roofGeo = G(
    (() => {
      const A = [-0.5, 0, -0.5], B = [0.5, 0, -0.5], C = [0.5, 0, 0.5], D = [-0.5, 0, 0.5], R1 = [-0.5, 1, 0], R2 = [0.5, 1, 0];
      const tri = [D, C, R2, D, R2, R1, B, A, R1, B, R1, R2, C, B, R2, A, D, R1];
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(tri.flat(), 3));
      g.computeVertexNormals();
      return g;
    })(),
  );
  const coneGeo = G(new THREE.ConeGeometry(1, 1, 6).translate(0, 0.5, 0));
  const lockShackleGeo = G(new THREE.TorusGeometry(0.15, 0.042, 5, 10, Math.PI));
  const coreGeo = G(new THREE.SphereGeometry(0.13, 8, 6));
  const plotGeo = G(new THREE.CylinderGeometry(1, 1, PLOT_TOP, 6).translate(0, PLOT_TOP / 2, 0));
  const plotBorderGeo = G(new THREE.RingGeometry(0.93, 1, 6).rotateX(-Math.PI / 2).rotateY(Math.PI / 2));
  const gBase = G(new THREE.CylinderGeometry(0.85, 1.0, 0.35, 6).translate(0, 0.175, 0));
  const gTower = G(new THREE.CylinderGeometry(0.34, 0.54, 3.9, 6).translate(0, 2.3, 0));
  const gBand = G(new THREE.CylinderGeometry(0.5, 0.5, 0.1, 6).translate(0, 1.7, 0));
  const gBeacon = G(new THREE.OctahedronGeometry(0.25, 0));
  const gRing = G(new THREE.TorusGeometry(1.4, 0.055, 6, 64));
  const gDome = G(new THREE.SphereGeometry(1.8, 20, 12));
  const crystalGeo = G(new THREE.OctahedronGeometry(0.9, 0));
  const crystalEdges = G(new THREE.EdgesGeometry(crystalGeo));
  const relayRingGeo = G(new THREE.TorusGeometry(RELAY_R, 0.09, 6, 120).rotateX(Math.PI / 2));
  const relayHaloGeo = G(new THREE.TorusGeometry(RELAY_R, 0.42, 6, 120).rotateX(Math.PI / 2));
  const relayOuterGeo = G(new THREE.TorusGeometry(RELAY_R + 0.8, 0.026, 4, 120).rotateX(Math.PI / 2));
  const tickGeo = G(new THREE.BoxGeometry(0.07, 0.07, 0.3));
  const shockGeo = G(new THREE.RingGeometry(0.93, 1, 80).rotateX(-Math.PI / 2));
  const discGeo = G(new THREE.CircleGeometry(1, 48).rotateX(-Math.PI / 2));
  const beamGeo = G(new THREE.CylinderGeometry(0.6, 0.6, 18, 16, 1, true).translate(0, 9, 0));
  const proxyHouse = G(new THREE.BoxGeometry(2.5, 3.2, 2.3).translate(0, 1.5, 0));
  const proxyGate = G(new THREE.CylinderGeometry(1.4, 1.4, 5.2, 8).translate(0, 2.6, 0));
  const proxyCrystal = G(new THREE.SphereGeometry(1.5, 8, 6));

  const litMat = M(new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true }));
  const glowMat = (world: boolean, tw: number) =>
    M(
      new THREE.ShaderMaterial({
        vertexShader: GLOW_VS,
        fragmentShader: GLOW_FS,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: { uScale: { value: 1 }, uPx: { value: 1 }, uTime: { value: 0 }, uTw: { value: tw }, uWorld: { value: world ? 1 : 0 } },
      }),
    );
  const haloMat = glowMat(true, 0);
  const starMat = glowMat(false, 0.55);
  const winMat = M(new THREE.MeshBasicMaterial({ color: 0xffffff }));
  const lockMat = M(new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false }));
  const coreMat = M(new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false }));
  const arcMat = M(
    new THREE.ShaderMaterial({
      vertexShader: ARC_VS,
      fragmentShader: ARC_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 }, uEntry: { value: 99 } },
    }),
  );
  const addMat = (c: THREE.Color, o = 1) =>
    M(new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, side: THREE.DoubleSide }));

  // ----- ground & stars & relay (static layer) -----
  const groundMat = M(
    new THREE.ShaderMaterial({
      vertexShader: GROUND_VS,
      fragmentShader: GROUND_FS,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uR: { value: 30 },
        uTime: { value: 0 },
        uC0: { value: new THREE.Color('#0C1A17') },
        uC1: { value: new THREE.Color('#13261F') },
        uMint: { value: MINT.clone() },
      },
    }),
  );
  const groundGeo = G(new THREE.CircleGeometry(1, 96).rotateX(-Math.PI / 2));
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.position.y = -0.02;
  ground.renderOrder = -2;
  scene.add(ground);

  const stars = (() => {
    const n = 2000;
    const rand = rng(77);
    const pos = new Float32Array(n * 3), size = new Float32Array(n), col = new Float32Array(n * 4), ph = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      // A dome of directions, from just under the horizon to high overhead; the ground hides the low ones.
      const th = rand() * Math.PI * 2;
      const el = -0.2 + Math.pow(rand(), 0.8) * 1.3;
      const R = 150 + rand() * 40;
      pos.set([Math.cos(th) * Math.cos(el) * R, Math.sin(el) * R, Math.sin(th) * Math.cos(el) * R], i * 3);
      size[i] = 1.8 + rand() * rand() * 4.5;
      const warm = rand() < 0.22;
      col.set(warm ? [1, 0.82, 0.6, 0.6 + rand() * 0.4] : [0.75, 1, 0.93, 0.55 + rand() * 0.45], i * 4);
      ph[i] = rand();
    }
    const g = G(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 4));
    g.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
    const p = new THREE.Points(g, starMat);
    p.frustumCulled = false;
    p.renderOrder = -3;
    return p;
  })();
  scene.add(stars);

  const relay = new THREE.Group();
  relay.position.y = RELAY_Y;
  const relayRing = new THREE.Mesh(relayRingGeo, addMat(MINT, 0.95));
  const relayHalo = new THREE.Mesh(relayHaloGeo, addMat(MINT, 0.07));
  const relayOuter = new THREE.Mesh(relayOuterGeo, addMat(MINT, 0.4));
  relayOuter.rotation.z = 0.12;
  const ticks = new THREE.InstancedMesh(tickGeo, M(new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.7, fog: false })), 28);
  for (let i = 0; i < 28; i++) {
    const a = (i / 28) * Math.PI * 2;
    ticks.setMatrixAt(i, mat(Math.cos(a) * (RELAY_R + 0.8), 0, Math.sin(a) * (RELAY_R + 0.8), 1, 1, i % 4 ? 0.6 : 1.4, -a + Math.PI / 2));
  }
  const tickGroup = new THREE.Group();
  tickGroup.add(ticks, relayOuter);
  relay.add(relayRing, relayHalo, tickGroup);
  const relayGlow = new Glow();
  relayGlow.add(0, 0, 0, 9, MINT, 0.22);
  relayGlow.build(haloMat, relay);
  scene.add(relay);

  // ----- pulse fx (persistent) -----
  const pulseCol = new THREE.Color();
  const shockMats = [addMat(ALERT, 0), addMat(ALERT, 0)];
  const shocks = shockMats.map((m) => {
    const s = new THREE.Mesh(shockGeo, m);
    s.visible = false;
    s.renderOrder = 2;
    scene.add(s);
    return s;
  });
  const flashMat = addMat(ALERT, 0);
  const flashDisc = new THREE.Mesh(discGeo, flashMat);
  flashDisc.visible = false;
  scene.add(flashDisc);
  const beamMat = M(
    new THREE.ShaderMaterial({
      vertexShader: BEAM_VS,
      fragmentShader: BEAM_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: { uColor: { value: ALERT.clone() }, uOpacity: { value: 0 } },
    }),
  );
  const beam = new THREE.Mesh(beamGeo, beamMat);
  beam.visible = false;
  scene.add(beam);

  const SPARKS = 360;
  const spark = {
    pos: new Float32Array(SPARKS * 3),
    vel: new Float32Array(SPARKS * 3),
    life: new Float32Array(SPARKS),
    max: new Float32Array(SPARKS),
    col: new Float32Array(SPARKS * 4),
    size: new Float32Array(SPARKS).fill(0.3),
    ph: new Float32Array(SPARKS),
    next: 0,
  };
  const sparkGeo = G(new THREE.BufferGeometry());
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(spark.pos, 3).setUsage(THREE.DynamicDrawUsage));
  sparkGeo.setAttribute('aSize', new THREE.BufferAttribute(spark.size, 1));
  sparkGeo.setAttribute('aCol', new THREE.BufferAttribute(spark.col, 4).setUsage(THREE.DynamicDrawUsage));
  sparkGeo.setAttribute('aPhase', new THREE.BufferAttribute(spark.ph, 1));
  const sparkPts = new THREE.Points(sparkGeo, haloMat);
  sparkPts.frustumCulled = false;
  scene.add(sparkPts);
  const burst = (p: THREE.Vector3, c: THREE.Color, n: number, speed: number) => {
    for (let k = 0; k < n; k++) {
      const i = spark.next++ % SPARKS;
      const a = Math.random() * Math.PI * 2, e = (Math.random() - 0.3) * 1.6, sp = speed * (0.4 + Math.random() * 0.9);
      spark.pos.set([p.x, p.y, p.z], i * 3);
      spark.vel.set([Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp + 1.5, Math.sin(a) * Math.cos(e) * sp], i * 3);
      spark.life[i] = spark.max[i] = 0.55 + Math.random() * 0.6;
      spark.col.set([c.r, c.g, c.b, 1], i * 4);
      spark.size[i] = 0.35 + Math.random() * 0.5;
    }
  };

  // ----- state -----
  let props: TrustSceneProps = { mode: 'live' };
  let sig = '';
  let data: Data | null = null;
  let hoveredId: string | null = null;
  let t = 0;
  let entryOn = false;
  let entryT0 = 0;
  let disposed = false;
  let lost = false;
  let lostTimer = 0;
  let visible = true;
  let reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) t = 4;
  let lastPulseAt: number | undefined;
  let pulseSeen = false;
  type Pulse = { kind: 'revoke' | 'challenge'; t0: number; dur: number; gw: string; x: number; z: number; y: number; res?: string; frozen: boolean };
  let pulse: Pulse | null = null;
  let pulseTimer = 0;
  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  let camDist = 34, camDistTarget = 34;
  let camTargetY = 5;
  let shake = 0;
  let w = 1, h = 1;
  let sized = false;

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const V = new THREE.Vector3();
  const V2 = new THREE.Vector3();
  const TM = new THREE.Matrix4();
  const C1 = new THREE.Color();

  // ----- data layer -----
  function disposeData(d: Data) {
    d.geos.forEach((g) => g.dispose());
    d.mats.forEach((m) => m.dispose());
    d.batches.forEach((b) => b.mesh?.dispose());
    d.glows.forEach((g) => g.geo.dispose());
    d.core?.dispose();
    d.halo?.geo.dispose();
  }

  function build(nodes: SceneNode[], edges: { from: string; to: string; live: boolean }[], first: boolean, prev: Set<string> | null): Data {
    const L = layout(nodes, edges);
    const group = new THREE.Group();
    const geos: THREE.BufferGeometry[] = [];
    const mats: THREE.Material[] = [];
    const own = <T extends THREE.Material>(m: T) => (mats.push(m), m);
    const boxes = new Batch(), roofs = new Batch(), cones = new Batch(), wins = new Batch(), lockB = new Batch(), lockS = new Batch();
    const batches = [boxes, roofs, cones, wins, lockB, lockS];
    const hal = new Glow();
    const glows = [hal];
    const owners: Owner[] = [];
    const gates = new Map<string, GateObj>();
    const ents = new Map<string, Entity>();
    const proxies: THREE.Mesh[] = [];
    const flickers: Data['flickers'] = [];
    const ids = new Set<string>();
    const plots: Data['plots'] = [];
    const arcs: Arc[] = [];

    const born = (id: string | undefined) => (first ? (reduced ? -99 : t) : id && prev?.has(id) ? -99 : id ? t : -99);
    const newOwner = (x: number, y: number, z: number, rot: number, id: string | undefined, delay: number): Owner => {
      const o: Owner = {
        x, y, z, rot, delay: first ? delay : 0, born: born(id), lift: 0, riseP: 0, parts: [], bobPhase: Math.random() * 6,
        M: new THREE.Matrix4(), lastSig: '', settled: false,
      };
      owners.push(o);
      return o;
    };
    const part = (o: Owner, b: Batch, color: THREE.Color, local: THREE.Matrix4, bob = false) => {
      const p: Part = { b, i: b.add(local, color), local, bob };
      o.parts.push(p);
      return p;
    };
    const proxy = (geo: THREE.BufferGeometry, ent: Entity, x: number, y: number, z: number, ry = 0) => {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ visible: false }));
      mats.push(m.material as THREE.Material);
      m.position.set(x, y, z);
      m.rotation.y = ry;
      m.userData.ent = ent;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      group.add(m);
      proxies.push(m);
    };

    // plots
    const plotAt = (d: (typeof L.districts)[number]) => {
      const mat = own(new THREE.MeshLambertMaterial({ color: 0x10261f, emissive: 0x08201a, flatShading: true }));
      const mesh = new THREE.Mesh(plotGeo, mat);
      mesh.position.set(d.x, 0, d.z);
      mesh.scale.set(d.r, 1, d.r);
      const bm = own(new THREE.MeshBasicMaterial({ color: MINT, transparent: true, opacity: 0.35, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
      const border = new THREE.Mesh(plotBorderGeo, bm);
      border.position.set(d.x, PLOT_TOP + 0.01, d.z);
      border.scale.set(d.r, 1, d.r);
      group.add(mesh, border);
      const p: Data['plots'][number] = { mesh, border: bm, mat };
      if (d.net) {
        const ent: Entity = {
          node: d.net, hover: 0, prio: 1, anchor: new THREE.Vector3(d.x, PLOT_TOP + 0.4, d.z + d.r * 0.8),
          apply: (e) => { bm.opacity = 0.35 + 0.65 * e.hover; mat.emissive.setRGB(0.04 + 0.1 * e.hover, 0.14 + 0.25 * e.hover, 0.11 + 0.2 * e.hover); },
        };
        mesh.userData.ent = ent;
        proxies.push(mesh);
        ents.set(d.net.id, ent);
        ids.add(d.net.id);
        p.ent = ent;
      }
      plots.push(p);
    };
    L.districts.forEach(plotAt);

    // houses
    let houseRank = 0;
    const totalHouses = L.districts.reduce((n, d) => n + d.clusters.reduce((m, c) => m + c.houses.length, 0), 0) + L.decor.length;
    const addHouse = (hs: HouseL, gwEnabled: boolean) => {
      const rand = rng(hs.seed);
      const id = hs.node?.id;
      const o = newOwner(hs.x, hs.baseY, hs.z, hs.rot, id, 0.12 + (0.6 * houseRank++) / Math.max(1, totalHouses));
      const s = 0.85 + rand() * 0.4;
      const wd = 1.7 * s * (0.9 + rand() * 0.25), hb = 1.2 * s * (0.9 + rand() * 0.45), dp = 1.5 * s;
      const rh = hb * (0.55 + rand() * 0.25);
      const bc = BODY[hs.seed % BODY.length];
      const body = part(o, boxes, bc, mat(0, hb / 2, 0, wd, hb, dp));
      o.bodyIdx = body.i;
      o.bodyCol = bc;
      part(o, roofs, ROOF[(hs.seed >>> 3) % ROOF.length], mat(0, hb, 0, wd + 0.34, rh, dp + 0.34));
      if (hs.seed % 2 === 0) {
        part(o, boxes, new THREE.Color('#3b2f2b'), mat(wd * 0.26, hb + rh * 0.55, -dp * 0.12, 0.22, 0.6, 0.22));
      } else {
        const ts = 0.7 + rand() * 0.3;
        const tx = wd * 0.5 + 0.75, tz = dp * 0.2;
        part(o, boxes, new THREE.Color('#3a2f26'), mat(tx, 0.18 * ts, tz, 0.12 * ts, 0.36 * ts, 0.12 * ts));
        part(o, cones, LEAF[hs.seed % LEAF.length], mat(tx, 0.3 * ts, tz, 0.5 * ts, 0.9 * ts, 0.5 * ts));
        part(o, cones, LEAF[(hs.seed + 1) % LEAF.length], mat(tx, 0.85 * ts, tz, 0.34 * ts, 0.7 * ts, 0.34 * ts));
      }
      // windows
      const lit = () => (rand() < 0.66 ? WARM : MINT);
      const dim = (c: THREE.Color) => (rand() < 0.78 ? c : WIN_OFF);
      const win = (x: number, y: number, z: number, sx: number, sy: number, sz: number, c: THREE.Color) => {
        const p = part(o, wins, c, mat(x, y, z, sx, sy, sz));
        if (c === WARM && rand() < 0.2) flickers.push({ b: wins, i: p.i, base: c, phase: rand() * 20 });
      };
      const fz = dp / 2 + 0.012;
      win(-wd * 0.27, hb * 0.62, fz, 0.38, 0.38, 0.03, dim(lit()));
      win(wd * 0.27, hb * 0.62, fz, 0.38, 0.38, 0.03, dim(lit()));
      win(0, 0.3, fz, 0.32, 0.6, 0.03, WARM.clone().multiplyScalar(0.8));
      win(wd / 2 + 0.012, hb * 0.6, 0, 0.03, 0.38, 0.38, dim(lit()));
      win(-wd / 2 - 0.012, hb * 0.6, 0.1, 0.03, 0.38, 0.38, dim(lit()));
      win(0, hb * 0.6, -dp / 2 - 0.012, 0.38, 0.38, 0.03, dim(lit()));
      // light pool in front of the door
      const pool = new THREE.Vector3(0, 0.12, dp / 2 + 0.9);
      const gi = hal.add(0, 0, 0, 3.2, WARM, 0.16);
      o.parts[o.parts.length - 1].glow = { g: hal, i: gi, at: pool };
      const ly = hb + rh + 0.7, lz = dp * 0.3;
      if (hs.node) {
        ids.add(hs.node.id);
        const lc = hs.live ? MINT : gwEnabled ? MINT.clone().multiplyScalar(0.5) : ALERT;
        const lb = part(o, lockB, lc, mat(0, ly, lz, 0.42, 0.3, 0.12), true);
        part(o, lockS, lc, mat(0, ly + 0.15, lz, 1, 1, 1), true);
        o.lockCol = { i: lb.i, base: lc };
        const li = hal.add(0, 0, 0, 1.7, lc, hs.live ? 0.55 : 0.34);
        lb.glow = { g: hal, i: li, at: new THREE.Vector3(0, ly, lz) };
        const ent: Entity = {
          node: hs.node, hover: 0, prio: 0, anchor: new THREE.Vector3(hs.x, hs.baseY + ly + 0.7, hs.z),
          apply: (e) => {
            o.lift = 0.3 * e.hover;
            o.settled = false;
            const k = 1 + 0.9 * e.hover;
            boxes.setColor(body.i, C1.copy(bc).multiplyScalar(k));
            lockB.setColor(lb.i, C1.copy(lc).multiplyScalar(1 + 0.8 * e.hover));
          },
        };
        o.ent = ent;
        ents.set(hs.node.id, ent);
        proxy(proxyHouse, ent, hs.x, hs.baseY, hs.z, hs.rot);
      }
      return { o, ly, lz, wd, hb, rh, dp };
    };

    // clusters: gateway + houses + arcs
    const arcB = new ArcBuilder();
    let relayIdx = 0;
    const lanes: Lane[] = [];
    const liveGw: { x: number; z: number }[] = [];
    const clientCurves = CLIENTS.map((c) => new THREE.CubicBezierCurve3(c, new THREE.Vector3(c.x * 0.55, c.y - 3, c.z * 0.55), new THREE.Vector3(0, RELAY_Y + 7, 0), new THREE.Vector3(0, RELAY_Y, 0)));
    const clientPts = clientCurves.map((c) => c.getPoints(24));
    let anyLive = false;

    L.districts.forEach((d) => {
      d.clusters.forEach((c) => {
        const gw = c.gateway;
        const gateEnabled = !gw || gw.enabled !== false;
        const lockPos: Record<string, THREE.Vector3> = {};
        c.houses.forEach((hs) => {
          const r = addHouse(hs, gateEnabled);
          if (hs.node) lockPos[hs.node.id] = new THREE.Vector3(hs.x, hs.baseY + r.ly, hs.z).add(V.set(Math.sin(hs.rot) * r.lz, 0, Math.cos(hs.rot) * r.lz));
        });
        if (!gw) return;
        ids.add(gw.id);
        const top = new THREE.Vector3(c.x, PLOT_TOP + GATE_TOP, c.z);
        const g = addGateway(c, gateEnabled);
        gates.set(gw.id, g);
        // relay -> gateway
        const lone = Math.hypot(c.x, c.z) < 1;
        const relayCurve = new THREE.CubicBezierCurve3(
          new THREE.Vector3(0, RELAY_Y, 0),
          new THREE.Vector3(lone ? 1.6 : 0, RELAY_Y - 4.5, lone ? 0.4 : 0),
          new THREE.Vector3(lone ? -1.4 : c.x * 0.85, top.y + 5.5, lone ? 0.8 : c.z * 0.85),
          top,
        );
        const live = c.gwLive;
        const dead = !gateEnabled;
        const rgb: [number, number, number] = dead ? [0.42, 0.14, 0.14] : [MINT.r, MINT.g, MINT.b];
        const a = live ? 0.8 : dead ? 0.5 : 0.2;
        const start = 0.08 + 0.04 * relayIdx++;
        arcs.push(arcB.add(relayCurve, rgb, a, 0, start, { gw: gw.id }));
        const relayPts = relayCurve.getPoints(32);
        anyLive = anyLive || live;
        if (live) liveGw.push({ x: c.x, z: c.z });
        // gateway -> houses
        c.houses.forEach((hs) => {
          if (!hs.node) return;
          const end = lockPos[hs.node.id];
          const mid = top.clone().add(end).multiplyScalar(0.5);
          mid.y = Math.max(top.y, end.y) + 2.2;
          const cv = new THREE.QuadraticBezierCurve3(top, mid, end);
          const hl = hs.live;
          arcs.push(arcB.add(cv, hl ? [MINT.r, MINT.g, MINT.b] : dead ? [0.42, 0.14, 0.14] : [0.25, 0.5, 0.45], hl ? 0.7 : 0.22, 0, 0.5 + 0.03 * (arcs.length % 8), { gw: gw.id, res: hs.node.id }));
          if (hl && lanes.length < MAX_PACKETS / PER_LANE) {
            const ci = hash32(hs.node.id) % CLIENTS.length;
            const hp = cv.getPoints(18);
            lanes.push(mkLane([...clientPts[ci], ...relayPts.slice(1), ...hp.slice(1)], gw.id, hs.node.id));
          }
        });
        if (live && !c.houses.some((x) => x.node)) {
          lanes.push(mkLane([...clientPts[hash32(gw.id) % CLIENTS.length], ...relayPts.slice(1)], gw.id));
        }
        // console control line
        if (L.consoleNode) {
          const cp = new THREE.Vector3(L.consolePos.x, 6.2, L.consolePos.z);
          const mid = cp.clone().add(top).multiplyScalar(0.5);
          mid.y += 2.5;
          arcs.push(arcB.add(new THREE.QuadraticBezierCurve3(cp, mid, top), [0.6, 1, 0.9], 0.4, 1, 0.3, { gw: gw.id }));
        }
      });
    });
    // inbound client paths (only when something is live)
    if (anyLive) clientCurves.forEach((cv, i) => arcs.push(arcB.add(cv, [MINT.r, MINT.g, MINT.b], 0.5, 2, 0.02 + i * 0.03, {})));
    const arcGeo = arcB.finish();
    let arcMesh: THREE.Mesh | null = null;
    if (arcs.length) {
      geos.push(arcGeo);
      arcMesh = new THREE.Mesh(arcGeo, arcMat);
      arcMesh.frustumCulled = false;
      arcMesh.renderOrder = 1;
      group.add(arcMesh);
    }

    // world decor + trees
    L.decor.forEach((hs) => addHouse(hs, true));
    L.trees.forEach((tr, i) => {
      const o = newOwner(tr.x, tr.baseY, tr.z, 0, undefined, 0.1 + 0.8 * ((i * 37) % 100) / 100);
      const s = tr.s;
      part(o, boxes, new THREE.Color('#3a2f26'), mat(0, 0.18 * s, 0, 0.14 * s, 0.36 * s, 0.14 * s));
      part(o, cones, LEAF[i % LEAF.length], mat(0, 0.3 * s, 0, 0.62 * s, 1.1 * s, 0.62 * s));
      part(o, cones, LEAF[(i + 1) % LEAF.length], mat(0, 0.95 * s, 0, 0.42 * s, 0.9 * s, 0.42 * s));
    });

    // console crystal
    let crystal: THREE.Group | null = null;
    let crystalEnt: Entity | null = null;
    if (L.consoleNode) {
      crystal = new THREE.Group();
      crystal.position.set(L.consolePos.x, 6.2, L.consolePos.z);
      const cm = own(new THREE.MeshLambertMaterial({ color: 0x2a6b5b, emissive: 0x1fb88c, emissiveIntensity: 0.55, flatShading: true }));
      const m = new THREE.Mesh(crystalGeo, cm);
      m.scale.set(0.8, 1.35, 0.8);
      const em = own(new THREE.LineBasicMaterial({ color: 0xaaffe6, transparent: true, opacity: 0.8, fog: false }));
      const edgesObj = new THREE.LineSegments(crystalEdges, em);
      edgesObj.scale.copy(m.scale);
      crystal.add(m, edgesObj);
      hal.add(crystal.position.x, crystal.position.y, crystal.position.z, 5, MINT, 0.32);
      crystalEnt = {
        node: L.consoleNode, hover: 0, prio: 0, anchor: new THREE.Vector3(crystal.position.x, crystal.position.y + 1.9, crystal.position.z),
        apply: (e) => { cm.emissiveIntensity = 0.55 + 0.8 * e.hover; crystal!.scale.setScalar(1 + 0.18 * e.hover); },
      };
      ents.set(L.consoleNode.id, crystalEnt);
      ids.add(L.consoleNode.id);
      proxy(proxyCrystal, crystalEnt, crystal.position.x, crystal.position.y, crystal.position.z);
      group.add(crystal);
    }

    // build instanced meshes
    boxes.build(boxGeo, litMat, group);
    roofs.build(roofGeo, litMat, group);
    cones.build(coneGeo, litMat, group);
    wins.build(boxGeo, winMat, group);
    lockB.build(boxGeo, lockMat, group);
    lockS.build(lockShackleGeo, lockMat, group);
    hal.build(haloMat, group);

    // packets
    const pkts: Pkt[] = [];
    let core: THREE.InstancedMesh | null = null;
    let halo: Glow | null = null;
    if (lanes.length) {
      lanes.forEach((ln, li) => {
        for (let k = 0; k < PER_LANE; k++) {
          pkts.push({ lane: ln, s: ((k + (li % 5) * 0.2) / PER_LANE) * ln.total * 0.999 % ln.total, speed: 6.5 + ((hash32(ln.res ?? ln.gw ?? '') % 100) / 100) * 2.5, state: 0, burstAt: 0, until: 0, seed: (li * 7 + k * 3) % 10 });
        }
      });
      core = new THREE.InstancedMesh(coreGeo, coreMat, pkts.length);
      core.frustumCulled = false;
      halo = new Glow();
      pkts.forEach((p) => {
        halo!.add(0, 0, 0, 1.6, MINT, 0.85);
        core!.setColorAt(halo!.n - 1, new THREE.Color(0xe8fff6));
        void p;
      });
      halo.build(haloMat, group);
      group.add(core);
      glows.push(halo);
    }

    return {
      group, geos, mats, batches, glows, owners, gates, ents, proxies, arcs, arcMesh, lanes, pkts, core, halo, flickers,
      crystal, crystalEnt, ids, layout: L, plots,
    };

    function addGateway(c: ClusterL, enabled: boolean): GateObj {
      const gw = c.gateway!;
      const g = new THREE.Group();
      g.position.set(c.x, PLOT_TOP, c.z);
      const tower = own(new THREE.MeshLambertMaterial({ color: enabled ? 0x2e5f53 : 0x1a2523, emissive: enabled ? 0x0e5a45 : 0x1c0707, flatShading: true }));
      const base = new THREE.Mesh(gBase, tower);
      const tw = new THREE.Mesh(gTower, tower);
      const bandMat = own(new THREE.MeshBasicMaterial({ color: enabled ? MINT : 0x6a2323, fog: false }));
      const band = new THREE.Mesh(gBand, bandMat);
      const beaconMat = own(new THREE.MeshBasicMaterial({ color: enabled ? 0xbfffe9 : ALERT, fog: false }));
      const beacon = new THREE.Mesh(gBeacon, beaconMat);
      beacon.position.y = 4.5;
      const ringMat = own(new THREE.MeshBasicMaterial({ color: enabled ? MINT : 0x6a2a2a, transparent: true, opacity: enabled ? 0.85 : 0.5, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      const ring = new THREE.Mesh(gRing, ringMat);
      ring.rotation.x = Math.PI / 2 + 0.42;
      const pivot = new THREE.Group();
      pivot.position.y = 2.8;
      pivot.add(ring);
      const domeMat = own(new THREE.MeshBasicMaterial({ color: ALERT, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      const dome = new THREE.Mesh(gDome, domeMat);
      dome.position.y = 2.6;
      dome.visible = false;
      g.add(base, tw, band, beacon, pivot, dome);
      group.add(g);
      const haloIdx = hal.add(c.x, PLOT_TOP + 4.5, c.z, enabled ? 2.6 : 4.2, enabled ? MINT : ALERT, enabled ? 0.55 : 0.6);
      const ent: Entity = {
        node: gw, hover: 0, prio: 0, anchor: new THREE.Vector3(c.x, PLOT_TOP + 5.5, c.z),
        apply: (e) => { g.position.y = PLOT_TOP + 0.3 * e.hover; tower.emissiveIntensity = 1 + 1.8 * e.hover; },
      };
      ents.set(gw.id, ent);
      proxy(proxyGate, ent, c.x, PLOT_TOP, c.z);
      return { id: gw.id, group: g, pivot, ring, dome, beacon, tower, ringMat, domeMat, beaconMat, haloIdx, enabled, x: c.x, z: c.z, born: born(gw.id), delay: first ? 0.05 : 0, ent, flash: 0 };
    }
  }

  function mkLane(pts: THREE.Vector3[], gw?: string, res?: string): Lane {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
    return { pts, cum, total: cum[cum.length - 1], gw, res };
  }

  class ArcBuilder {
    pos: number[] = [];
    uv: number[] = [];
    col: number[] = [];
    start: number[] = [];
    kind: number[] = [];
    len: number[] = [];
    idx: number[] = [];
    v = 0;
    add(curve: THREE.Curve<THREE.Vector3>, rgb: [number, number, number], a: number, kind: number, start: number, tag: { gw?: string; res?: string }): Arc {
      const tube = new THREE.TubeGeometry(curve, 32, 0.03, 4, false);
      const p = tube.getAttribute('position'), u = tube.getAttribute('uv');
      const n = p.count, len = curve.getLength();
      for (let i = 0; i < n; i++) {
        this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
        this.uv.push(u.getX(i), u.getY(i));
        this.col.push(rgb[0], rgb[1], rgb[2], a);
        this.start.push(start);
        this.kind.push(kind);
        this.len.push(len);
      }
      const ix = tube.getIndex()!;
      for (let i = 0; i < ix.count; i++) this.idx.push(ix.getX(i) + this.v);
      const arc: Arc = { v0: this.v, vN: n, rgb, a, ...tag };
      this.v += n;
      tube.dispose();
      return arc;
    }
    finish() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
      g.setAttribute('aCol', new THREE.BufferAttribute(new Float32Array(this.col), 4).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('aStart', new THREE.Float32BufferAttribute(this.start, 1));
      g.setAttribute('aKind', new THREE.Float32BufferAttribute(this.kind, 1));
      g.setAttribute('aLen', new THREE.Float32BufferAttribute(this.len, 1));
      g.setIndex(this.idx);
      return g;
    }
  }

  function setArc(d: Data, arc: Arc, r: number, g: number, b: number, a: number) {
    const at = d.arcMesh!.geometry.getAttribute('aCol');
    const arr = at.array as Float32Array;
    for (let i = arc.v0; i < arc.v0 + arc.vN; i++) arr.set([r, g, b, a], i * 4);
    at.needsUpdate = true;
  }

  // ----- rebuild on data change -----
  function rebuild(nodes: SceneNode[], edges: { from: string; to: string; live: boolean }[]) {
    const first = !data;
    const old = data;
    const next = build(nodes, edges, first, old ? old.ids : null);
    if (first) {
      entryOn = !reduced;
      entryT0 = t;
    }
    data = next;
    scene.add(next.group);
    if (old) {
      scene.remove(old.group);
      disposeData(old);
    }
    if (hoveredId && !next.ents.has(hoveredId)) setHover(null);
    const L = next.layout;
    groundMat.uniforms.uR.value = L.ground;
    ground.scale.set(L.ground, 1, L.ground);
    fit(L);
    next.owners.forEach((o) => (o.lastSig = ''));
    refreshAll(next, t, true);
    if (data && entryOn === false) arcMat.uniforms.uEntry.value = 99;
  }

  function fit(L: Layout) {
    const ext = Math.max(L.extent + (L.consoleNode ? 6 : 3), 11);
    const tanH = Math.tan((FOV * Math.PI) / 360);
    const aspect = w / h;
    const dv = (12.5 + ext * 0.6) / 2 / tanH;
    const dh = (ext * 2 + 4) / 2 / (tanH * aspect);
    camDistTarget = Math.max(dv, dh, 26);
    camTargetY = 5.2;
    if (!camFitted) {
      camDist = camDistTarget;
      camFitted = true;
    }
  }
  let camFitted = false;

  // ----- per-frame data animation -----
  function refreshAll(d: Data, now: number, force: boolean) {
    for (const o of d.owners) refresh(d, o, now, force);
    d.batches.forEach((b) => b.flush());
  }

  function refresh(d: Data, o: Owner, now: number, force: boolean) {
    const p = o.born < -50 ? 1 : easeOut((now - o.born - o.delay) / 0.55);
    const bob = o.ent && o.lockCol ? Math.sin(now * 1.3 + o.bobPhase) * 0.07 : 0;
    const lift = o.lift;
    const sig = `${p.toFixed(3)}|${lift.toFixed(3)}|${o.lockCol && !reduced ? bob.toFixed(3) : ''}`;
    o.settled = p >= 1 && !o.lockCol && lift === 0;
    if (!force && sig === o.lastSig) return;
    o.lastSig = sig;
    o.M.compose(V.set(o.x, o.y + lift, o.z), Q.setFromEuler(E.set(0, o.rot, 0)), V2.set(1, Math.max(0.001, p), 1));
    for (const part of o.parts) {
      TM.multiplyMatrices(o.M, part.local);
      if (part.bob) TM.elements[13] += bob * p;
      part.b.mesh?.setMatrixAt(part.i, TM);
      part.b.dirtyM = true;
      if (part.glow) {
        V.copy(part.glow.at).applyMatrix4(o.M);
        if (part.bob) V.y += bob * p;
        part.glow.g.move(part.glow.i, V);
      }
    }
  }

  // ----- hover / label -----
  function setHover(id: string | null) {
    if (hoveredId === id) return;
    hoveredId = id;
    const e = id && data ? data.ents.get(id) : null;
    canvas.style.cursor = e ? 'pointer' : 'default';
    if (e) {
      const n = e.node;
      labelA.textContent = n.label;
      const state = n.kind === 'connector' ? (n.enabled === false ? 'Disabled' : 'Enabled') : '';
      labelB.textContent = [n.sublabel, state].filter(Boolean).join(' · ');
      labelB.style.display = labelB.textContent ? '' : 'none';
      label.style.opacity = '1';
    } else label.style.opacity = '0';
    requestRender();
  }

  function placeLabel() {
    const e = hoveredId && data ? data.ents.get(hoveredId) : null;
    if (!e) return;
    V.copy(e.anchor).project(camera);
    const x = (V.x * 0.5 + 0.5) * w, y = (-V.y * 0.5 + 0.5) * h;
    const lw = label.offsetWidth, lh = label.offsetHeight;
    const px = Math.min(w - lw / 2 - 4, Math.max(lw / 2 + 4, x));
    const py = Math.max(lh + 6, y);
    label.style.transform = `translate(${px - lw / 2}px,${py - lh - 8}px)`;
  }

  function pick(ev: PointerEvent): string | null {
    if (!data || props.mode === 'ambient') return null;
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    let net: Entity | null = null;
    for (const hit of raycaster.intersectObjects(data.proxies, false)) {
      const e = hit.object.userData.ent as Entity;
      if (e.prio === 0) return e.node.id;
      net = net ?? e;
    }
    return net ? net.node.id : null;
  }

  const onMove = (ev: PointerEvent) => {
    if (ev.pointerType === 'touch') return;
    setHover(pick(ev));
  };
  const onLeave = () => setHover(null);
  let down: { x: number; y: number } | null = null;
  const onDown = (ev: PointerEvent) => {
    down = { x: ev.clientX, y: ev.clientY };
  };
  const onUp = (ev: PointerEvent) => {
    const d0 = down;
    down = null;
    if (!d0 || Math.hypot(ev.clientX - d0.x, ev.clientY - d0.y) >= 5 || props.mode === 'ambient') return;
    const id = pick(ev);
    const e = id && data ? data.ents.get(id) : null;
    if (e) props.onNodeSelect?.(e.node);
  };
  const onWinMove = (ev: PointerEvent) => {
    if (reduced) return;
    const r = container.getBoundingClientRect();
    pointer.tx = Math.max(-1, Math.min(1, ((ev.clientX - r.left) / Math.max(1, r.width)) * 2 - 1));
    pointer.ty = Math.max(-1, Math.min(1, ((ev.clientY - r.top) / Math.max(1, r.height)) * 2 - 1));
    requestRender();
  };
  const onWinOut = (ev: MouseEvent) => {
    if (!ev.relatedTarget) pointer.tx = pointer.ty = 0;
  };
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointerup', onUp);
  window.addEventListener('pointermove', onWinMove, { passive: true });
  document.addEventListener('mouseout', onWinOut);

  // ----- pulse -----
  function startPulse(p: ScenePulse & { nodeId?: string }) {
    if (!data) return;
    let gw: GateObj | undefined;
    let res: string | undefined;
    const target = p.nodeId ? data.layout.districts.flatMap((d) => d.clusters).find((c) => c.gateway?.id === p.nodeId || c.houses.some((x) => x.node?.id === p.nodeId)) : undefined;
    if (target?.gateway) {
      gw = data.gates.get(target.gateway.id);
      if (target.gateway.id !== p.nodeId) res = p.nodeId;
    }
    if (!gw) gw = [...data.gates.values()].find((g) => g.enabled) ?? [...data.gates.values()][0];
    if (!gw) return;
    endPulse();
    pulse = { kind: p.kind, t0: t, dur: p.kind === 'revoke' ? 1.8 : 1.0, gw: gw.id, x: gw.x, z: gw.z, y: PLOT_TOP, res, frozen: reduced };
    pulseCol.copy(p.kind === 'revoke' ? ALERT : EMBER);
    shake = reduced ? 0 : p.kind === 'revoke' ? 0.3 : 0.12;
    if (reduced) {
      clearTimeout(pulseTimer);
      pulseTimer = window.setTimeout(() => {
        endPulse();
        requestRender();
      }, pulse.dur * 1000);
    }
  }

  function endPulse() {
    if (!pulse) return;
    const d = data;
    if (d) {
      const g = d.gates.get(pulse.gw);
      if (g) restoreGate(g);
      d.arcs.forEach((a) => a.gw === pulse!.gw && d.arcMesh && setArc(d, a, a.rgb[0], a.rgb[1], a.rgb[2], a.a));
      for (const p of d.pkts) if (p.lane.gw === pulse.gw) p.state = p.state === 3 ? 3 : 0;
    }
    pulse = null;
    shocks.forEach((s) => (s.visible = false));
    flashDisc.visible = false;
    beam.visible = false;
  }

  function restoreGate(g: GateObj) {
    g.flash = 0;
    g.dome.visible = false;
    g.ringMat.color.copy(g.enabled ? MINT : C1.set(0x6a2a2a));
    g.ringMat.opacity = g.enabled ? 0.85 : 0.5;
    g.ring.scale.setScalar(1);
  }

  function tickPulse(d: Data) {
    if (!pulse) return;
    const p = pulse;
    const el = p.frozen ? 0.28 * p.dur : t - p.t0;
    const u = el / p.dur;
    if (u >= 1) {
      endPulse();
      return;
    }
    const strong = p.kind === 'revoke';
    const k = strong ? 1 : 0.6;
    const g = d.gates.get(p.gw);
    const maxR = strong ? 17 : 10;
    // ground shockwave rings
    shocks.forEach((s, i) => {
      const uu = clamp01((el - i * 0.2) / (p.dur * 0.85));
      s.visible = i === 0 || strong ? uu > 0 && uu < 1 : false;
      s.position.set(p.x, 0.22 + i * 0.01, p.z);
      s.scale.setScalar(0.6 + easeOut(uu) * maxR * (i ? 0.7 : 1));
      shockMats[i].color.copy(pulseCol);
      shockMats[i].opacity = Math.pow(1 - uu, 1.15) * (i ? 0.6 : 1) * Math.min(1, k + 0.2);
    });
    flashDisc.visible = true;
    flashDisc.position.set(p.x, 0.2, p.z);
    flashDisc.scale.setScalar(2 + easeOut(u * 1.5) * maxR * 0.6);
    flashMat.color.copy(pulseCol);
    flashMat.opacity = 0.33 * Math.pow(1 - clamp01(u * 1.6), 2) * k;
    // light column
    beam.visible = true;
    beam.position.set(p.x, 0, p.z);
    beamMat.uniforms.uColor.value.copy(pulseCol);
    beamMat.uniforms.uOpacity.value = (el < 0.15 ? el / 0.15 : Math.pow(1 - clamp01((el - 0.15) / (p.dur * 0.7)), 1.5)) * 0.85 * k;
    beam.scale.set(1 + el * 2.2, 1, 1 + el * 2.2);
    // flicker envelope for gateway + arcs
    const flick = 0.78 + 0.22 * Math.cos(el * (strong ? 22 : 16));
    const env = Math.pow(1 - clamp01(u), 0.8) * flick * k;
    if (g) {
      g.flash = env;
      g.dome.visible = true;
      g.domeMat.color.copy(pulseCol);
      g.domeMat.opacity = Math.min(0.7, env * (strong ? 0.8 : 0.5));
      g.dome.scale.setScalar(1 + 0.12 * Math.sin(el * 20));
      g.ringMat.color.copy(pulseCol);
      g.ringMat.opacity = 1;
      g.ring.scale.setScalar(1 + 0.3 * env);
    }
    for (const a of d.arcs) {
      if (a.gw !== p.gw || !d.arcMesh) continue;
      const hit = !p.res || !a.res || a.res === p.res ? 1 : 0.55;
      const m = Math.min(1, env * hit * 1.15);
      setArc(d, a, a.rgb[0] + (pulseCol.r * 1.4 - a.rgb[0]) * m, a.rgb[1] + (pulseCol.g * 1.4 - a.rgb[1]) * m, a.rgb[2] + (pulseCol.b * 1.4 - a.rgb[2]) * m, Math.min(1, a.a + (1 - a.a) * m));
    }
  }

  // ----- packets -----
  function tickPackets(d: Data, dt: number) {
    if (!d.core || !d.halo) return;
    const vis = entryOn ? smooth(0.9, 1.4, t - entryT0) : 1;
    const gwPos = pulse ? V2.set(pulse.x, PLOT_TOP + GATE_TOP, pulse.z) : null;
    let ci = 0;
    for (let i = 0; i < d.pkts.length; i++) {
      const p = d.pkts[i];
      if (p.state === 3) {
        if (!pulse || t >= p.until) {
          p.state = 0;
          p.s = 0;
        } else {
          TM.makeScale(0, 0, 0);
          d.core.setMatrixAt(i, TM);
          d.halo.setCol(i, MINT, 0);
          continue;
        }
      }
      if (!reduced) p.s += p.speed * dt;
      if (p.s > p.lane.total) p.s -= p.lane.total;
      sampleLane(p.lane, p.s, V);
      if (pulse && gwPos && p.lane.gw === pulse.gw && !pulse.frozen) {
        if (p.state === 0 && V.distanceTo(gwPos) < 16 && (pulse.kind === 'revoke' || p.seed % 5 < 3)) {
          p.state = 1;
          p.burstAt = t + 0.1 + (p.seed % 5) * 0.07 + V.distanceTo(gwPos) * 0.012;
          C1.copy(pulseCol);
          d.core.setColorAt(i, C1);
          ci = 1;
        }
        if (p.state === 1 && t >= p.burstAt) {
          burst(V, pulseCol, pulse.kind === 'revoke' ? 9 : 4, pulse.kind === 'revoke' ? 5 : 3);
          p.state = 3;
          p.until = pulse.t0 + pulse.dur + 0.15;
          TM.makeScale(0, 0, 0);
          d.core.setMatrixAt(i, TM);
          d.halo.setCol(i, MINT, 0);
          continue;
        }
      } else if (p.state === 1 && !pulse) {
        p.state = 0;
        d.core.setColorAt(i, C1.set(0xe8fff6));
        ci = 1;
      }
      const sc = smooth(0, 3, p.s) * smooth(0, 3, p.lane.total - p.s) * vis;
      TM.makeScale(sc, sc, sc).setPosition(V);
      d.core.setMatrixAt(i, TM);
      d.halo.move(i, V);
      const hot = p.state === 1;
      d.halo.setCol(i, hot ? pulseCol : MINT, 0.8 * sc);
    }
    d.core.instanceMatrix.needsUpdate = true;
    if (ci && d.core.instanceColor) d.core.instanceColor.needsUpdate = true;
  }

  function sampleLane(l: Lane, s: number, out: THREE.Vector3) {
    let lo = 0, hi = l.cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (l.cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const f = (s - l.cum[lo]) / Math.max(1e-6, l.cum[hi] - l.cum[lo]);
    out.lerpVectors(l.pts[lo], l.pts[hi], clamp01(f));
  }

  // ----- main tick -----
  function tick(dt: number) {
    t += dt;
    const snap = !running;
    const d = data;
    // uniforms
    groundMat.uniforms.uTime.value = t;
    arcMat.uniforms.uTime.value = t;
    haloMat.uniforms.uTime.value = t;
    starMat.uniforms.uTime.value = t;
    if (entryOn && t - entryT0 > ENTRY + 0.5) entryOn = false;
    arcMat.uniforms.uEntry.value = entryOn ? t - entryT0 : 99;

    // relay
    relay.rotation.y = t * 0.08;
    tickGroup.rotation.y = -t * 0.22;
    relayRing.scale.setScalar(1 + 0.012 * Math.sin(t * 1.6));

    // camera
    const k = snap ? 1 : 1 - Math.exp(-dt * 3.2);
    pointer.x += (pointer.tx - pointer.x) * k;
    pointer.y += (pointer.ty - pointer.y) * k;
    camDist += (camDistTarget - camDist) * (snap ? 1 : 1 - Math.exp(-dt * 2));
    const drift = reduced ? 0 : t;
    const az = 0.38 + Math.sin(drift * 0.06) * 0.07 - pointer.x * 0.09;
    const el = 0.5 + Math.sin(drift * 0.045 + 1) * 0.02 + pointer.y * 0.045;
    shake *= snap ? 0 : Math.exp(-dt * 4);
    const sx = shake * Math.sin(t * 61), sy = shake * Math.cos(t * 53);
    camera.position.set(
      Math.sin(az) * Math.cos(el) * camDist + sx,
      camTargetY + Math.sin(el) * camDist + sy,
      Math.cos(az) * Math.cos(el) * camDist,
    );
    camera.lookAt(0, camTargetY, 0);
    (scene.fog as THREE.Fog).near = camDist * 0.95;
    (scene.fog as THREE.Fog).far = camDist * 2.7;

    if (d) {
      // hover easing
      for (const e of d.ents.values()) {
        const target = e.node.id === hoveredId ? 1 : 0;
        const nh = snap ? target : e.hover + (target - e.hover) * (1 - Math.exp(-dt * 14));
        const nx = Math.abs(nh - target) < 0.004 ? target : nh;
        if (nx !== e.hover) {
          e.hover = nx;
          e.apply(e, t);
        }
      }
      for (const o of d.owners) if (!o.settled) refresh(d, o, t, false);
      // flicker
      if (!reduced) for (const f of d.flickers) {
        const n = 0.8 + 0.2 * Math.sin(t * 9 + f.phase) * Math.sin(t * 3.7 + f.phase * 2);
        f.b.setColor(f.i, C1.copy(f.base).multiplyScalar(n));
      }
      d.batches.forEach((b) => b.flush());
      // gateways
      for (const g of d.gates.values()) {
        const p = g.born < -50 ? 1 : easeOut((t - g.born - g.delay) / 0.55);
        g.group.scale.y = Math.max(0.001, p);
        g.pivot.rotation.y = g.enabled ? t * 0.6 : t * 0.08;
        if (!g.enabled) {
          const b = 0.5 + 0.5 * Math.sin(t * 1.4);
          g.beaconMat.color.copy(ALERT).multiplyScalar(0.35 + 0.65 * b);
          hal0(d).setCol(g.haloIdx, ALERT, 0.15 + 0.6 * b);
        } else hal0(d).setCol(g.haloIdx, g.flash > 0 ? pulseCol : MINT, 0.5 + 0.1 * Math.sin(t * 1.7) + g.flash * 0.4);
        g.beacon.rotation.y = t * 1.2;
      }
      if (d.crystal) {
        d.crystal.rotation.y = t * 0.5;
        d.crystal.position.y = 6.2 + Math.sin(t * 0.9) * 0.25;
      }
      tickPulse(d);
      tickPackets(d, dt);
    }
    // sparks
    for (let i = 0; i < SPARKS; i++) {
      if (spark.life[i] <= 0) {
        spark.col[i * 4 + 3] = 0;
        continue;
      }
      spark.life[i] -= dt;
      spark.vel[i * 3 + 1] -= 9 * dt;
      spark.pos[i * 3] += spark.vel[i * 3] * dt;
      spark.pos[i * 3 + 1] += spark.vel[i * 3 + 1] * dt;
      spark.pos[i * 3 + 2] += spark.vel[i * 3 + 2] * dt;
      spark.col[i * 4 + 3] = Math.max(0, spark.life[i] / spark.max[i]);
    }
    sparkGeo.getAttribute('position').needsUpdate = true;
    sparkGeo.getAttribute('aCol').needsUpdate = true;
    sparkGeo.getAttribute('aSize').needsUpdate = true;
    camera.updateMatrixWorld();
    placeLabel();
  }
  const hal0 = (d: Data) => d.glows[0];

  function render() {
    renderer.render(scene, camera);
  }

  // ----- loop control -----
  let running = false;
  let raf = 0;
  let last = 0;
  let stillQueued = false;
  const shouldRun = () => !reduced && !document.hidden && visible && !lost && !disposed;
  function frame(now: number) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    tick(dt);
    render();
  }
  function sync() {
    if (shouldRun()) {
      if (running) return;
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    } else {
      running = false;
      cancelAnimationFrame(raf);
    }
  }
  function requestRender() {
    if (running || disposed || lost || stillQueued) return;
    stillQueued = true;
    requestAnimationFrame(() => {
      stillQueued = false;
      if (disposed || running || lost) return;
      tick(0);
      render();
    });
  }

  const io = new IntersectionObserver((es) => {
    visible = es[es.length - 1].isIntersecting;
    sync();
    requestRender();
  });
  io.observe(container);
  const onVis = () => {
    sync();
    requestRender();
  };
  document.addEventListener('visibilitychange', onVis);
  const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const onMq = () => {
    reduced = !!mq?.matches;
    if (reduced) t = Math.max(t, 4);
    sync();
    requestRender();
  };
  mq?.addEventListener?.('change', onMq);
  const onLost = (e: Event) => {
    e.preventDefault();
    lost = true;
    sync();
    lostTimer = window.setTimeout(() => lost && unavailable(), 2500);
  };
  const onRestored = () => {
    clearTimeout(lostTimer);
    lost = false;
    sync();
    requestRender();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  function resize() {
    if (disposed) return;
    const nw = Math.max(1, container.clientWidth), nh = Math.max(1, container.clientHeight);
    if (nw === w && nh === h && sized) return;
    sized = true;
    w = nw;
    h = nh;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const px = renderer.getPixelRatio();
    const scale = (h * px) / (2 * Math.tan((FOV * Math.PI) / 360));
    for (const m of [haloMat, starMat]) {
      m.uniforms.uScale.value = scale;
      m.uniforms.uPx.value = px;
    }
    if (data) fit(data.layout);
    requestRender();
  }

  function update(p: TrustSceneProps) {
    if (disposed) return;
    props = p;
    canvas.style.pointerEvents = p.mode === 'ambient' ? 'none' : '';
    const nodes = p.mode === 'ambient' ? AMBIENT.nodes : p.nodes ?? [];
    const edges = p.mode === 'ambient' ? AMBIENT.edges : p.edges ?? [];
    const s =
      p.mode +
      nodes.map((n) => `${n.id}|${n.kind}|${n.label}|${n.sublabel ?? ''}|${n.enabled}|${n.href ?? ''}`).join('~') +
      '#' + edges.map((e) => `${e.from}>${e.to}:${e.live}`).join('~');
    if (s !== sig) {
      sig = s;
      rebuild(nodes, edges);
      if (p.mode === 'ambient') setHover(null);
    }
    // A pulse already present on first call is history; only a changed `at` plays.
    const pa = p.pulse?.at;
    if (!pulseSeen) pulseSeen = true;
    else if (p.pulse && pa !== lastPulseAt) startPulse(p.pulse);
    lastPulseAt = pa;
    sync();
    requestRender();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    running = false;
    cancelAnimationFrame(raf);
    clearTimeout(lostTimer);
    clearTimeout(pulseTimer);
    io.disconnect();
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('mouseout', onWinOut);
    window.removeEventListener('pointermove', onWinMove);
    mq?.removeEventListener?.('change', onMq);
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerleave', onLeave);
    canvas.removeEventListener('pointerdown', onDown);
    canvas.removeEventListener('pointerup', onUp);
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
    if (data) {
      scene.remove(data.group);
      disposeData(data);
      data = null;
    }
    ticks.dispose();
    shared.g.forEach((g) => g.dispose());
    shared.m.forEach((m) => m.dispose());
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
    label.remove();
  }

  resize();
  return { update, resize, dispose };
}
