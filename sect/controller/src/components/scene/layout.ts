// Pure, framework-free placement for the trust scene. No three.js, no browser globals:
// the same nodes and edges always give the same picture.
import type { SceneEdge, SceneNode } from './types';

export function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function rng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type HouseL = {
  /** Absent for decorative houses. */
  node?: SceneNode;
  x: number;
  z: number;
  baseY: number;
  /** Yaw so the door (+z) faces the gateway. */
  rot: number;
  seed: number;
  live: boolean;
};
export type ClusterL = {
  gateway?: SceneNode;
  gwLive: boolean;
  x: number;
  z: number;
  r: number;
  houses: HouseL[];
};
export type DistrictL = { net?: SceneNode; x: number; z: number; r: number; clusters: ClusterL[] };
export type TreeL = { x: number; z: number; baseY: number; s: number };
export type Layout = {
  districts: DistrictL[];
  consoleNode?: SceneNode;
  consolePos: { x: number; z: number };
  decor: HouseL[];
  trees: TreeL[];
  /** Radius of everything that is placed (districts included). */
  extent: number;
  /** Radius of the ground disc. */
  ground: number;
};

export const PLOT_TOP = 0.16;
const MIN_SLOTS = 5;

type Obs = { x: number; z: number; r: number };

function clusterRadius(slots: number) {
  const rho = slots > 1 ? Math.max(3, 1.2 / Math.sin(Math.min(1.5, 2.65 / slots))) : 3;
  return rho + 1.6;
}

export function layout(nodes: SceneNode[], edges: SceneEdge[]): Layout {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const l = adj.get(a);
    if (l) l.push(b);
    else adj.set(a, [b]);
  };
  for (const e of edges) {
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const nb = (id: string, kind: SceneNode['kind']) =>
    (adj.get(id) ?? []).map((i) => byId.get(i)).find((n) => n?.kind === kind);
  const liveEdge = (id: string, skipConsole = false) =>
    edges.some(
      (e) =>
        e.live &&
        (e.from === id || e.to === id) &&
        !(skipConsole && (byId.get(e.from === id ? e.to : e.from)?.kind === 'console')),
    );
  const hasEdge = (id: string) => (adj.get(id) ?? []).some((o) => byId.get(o)?.kind !== 'console');

  const nets = nodes.filter((n) => n.kind === 'network');
  const gws = nodes.filter((n) => n.kind === 'connector');
  const ress = nodes.filter((n) => n.kind === 'resource');
  const consoleNode = nodes.find((n) => n.kind === 'console');

  type RawC = { gateway?: SceneNode; res: SceneNode[] };
  type RawD = { net?: SceneNode; clusters: Map<string, RawC> };
  const ds = new Map<string, RawD>();
  const getD = (key: string, net?: SceneNode) => {
    let d = ds.get(key);
    if (!d) ds.set(key, (d = { net, clusters: new Map() }));
    return d;
  };
  nets.forEach((n) => getD(n.id, n));
  const gwC = new Map<string, RawC>();
  gws.forEach((g, i) => {
    const net = nb(g.id, 'network') ?? (nets.length ? nets[i % nets.length] : undefined);
    const c: RawC = { gateway: g, res: [] };
    (net ? getD(net.id, net) : getD('gw:' + g.id)).clusters.set(g.id, c);
    gwC.set(g.id, c);
  });
  ress.forEach((r, i) => {
    let c: RawC | undefined;
    const g = nb(r.id, 'connector');
    if (g) c = gwC.get(g.id);
    const net = nb(r.id, 'network');
    if (!c && net) {
      const d = ds.get(net.id);
      c = d && [...d.clusters.values()].find((x) => x.gateway);
    }
    if (!c && !net && gws.length) c = gwC.get(gws[i % gws.length].id);
    if (!c) {
      const d = net ? ds.get(net.id)! : nets.length ? ds.get(nets[i % nets.length].id)! : getD('loose');
      c = d.clusters.get('loose');
      if (!c) d.clusters.set('loose', (c = { res: [] }));
    }
    c.res.push(r);
  });

  // Sizes
  const sized = [...ds.values()].map((d) => {
    const cs = [...d.clusters.values()].map((c) => ({
      c,
      rc: clusterRadius(Math.max(c.res.length, MIN_SLOTS)),
    }));
    const rcMax = cs.reduce((m, c) => Math.max(m, c.rc), 0);
    const m = cs.length;
    const s = m > 1 ? (rcMax + 0.2) / Math.sin(Math.PI / m) : 0;
    const r = m === 0 ? 3.4 : (s + rcMax) * 1.18;
    return { d, cs, s, r };
  });

  const n = sized.length;
  const rMax = sized.reduce((m, d) => Math.max(m, d.r), 0);
  const ringR = n <= 1 ? 0 : Math.max(rMax + 3.5, (rMax + 1.2) / Math.sin(Math.PI / n));
  const obstacles: Obs[] = [];
  const decor: HouseL[] = [];
  const trees: TreeL[] = [];

  const districts: DistrictL[] = sized.map((sd, k) => {
    const th = n <= 1 ? 0 : 0.6 + (2 * Math.PI * k) / n;
    const dx = ringR * Math.cos(th);
    const dz = ringR * Math.sin(th);
    const clusters: ClusterL[] = sd.cs.map(({ c, rc }, j) => {
      const m = sd.cs.length;
      const phi = th + (2 * Math.PI * j) / Math.max(1, m);
      const cx = dx + (m > 1 ? sd.s * Math.cos(phi) : 0);
      const cz = dz + (m > 1 ? sd.s * Math.sin(phi) : 0);
      const dir = Math.hypot(cx, cz) < 0.01 ? Math.PI / 2 : Math.atan2(cz, cx);
      // Houses sit behind their gateway as seen from the camera (+z), doors turned to it.
      const out = Math.atan2(-1 + 0.5 * Math.sin(dir), 0.5 * Math.cos(dir)) + 0.55;
      const real = c.res.length;
      const T = Math.max(real, MIN_SLOTS);
      const rho = rc - 1.6;
      const step = T > 1 ? 2 * Math.asin(Math.min(1, 1.2 / rho)) : 0;
      const gwLive =
        !!c.gateway &&
        c.gateway.enabled !== false &&
        (liveEdge(c.gateway.id, true) || !hasEdge(c.gateway.id));
      const off = Math.floor((T - real) / 2);
      const houses: HouseL[] = [];
      for (let i = 0; i < T; i++) {
        const a = out + (i - (T - 1) / 2) * step;
        const hx = cx + rho * Math.cos(a);
        const hz = cz + rho * Math.sin(a);
        const node = i >= off && i < off + real ? c.res[i - off] : undefined;
        const seed = hash32(node ? node.id : `${c.gateway?.id ?? 'x'}#${i}`);
        const jitter = ((seed % 1000) / 1000 - 0.5) * 0.3;
        houses.push({
          node,
          x: hx,
          z: hz,
          baseY: PLOT_TOP,
          rot: Math.atan2(cx - hx, cz - hz) + jitter,
          seed,
          live: !!node && gwLive && liveEdge(node.id),
        });
        obstacles.push({ x: hx, z: hz, r: 1.45 });
      }
      obstacles.push({ x: cx, z: cz, r: 1.3 });
      return { gateway: c.gateway, gwLive, x: cx, z: cz, r: rc, houses };
    });
    return { net: sd.d.net, x: dx, z: dz, r: sd.r, clusters };
  });

  // Trees inside plots, then a loose ring of houses and trees outside.
  const scatter = (rand: () => number, cx: number, cz: number, r0: number, r1: number, tries: number, baseY: number, want: number, ok: (x: number, z: number) => boolean = () => true) => {
    let got = 0;
    for (let t = 0; t < tries && got < want; t++) {
      const a = rand() * Math.PI * 2;
      const rr = r0 + (r1 - r0) * Math.sqrt(rand());
      const x = cx + rr * Math.cos(a);
      const z = cz + rr * Math.sin(a);
      const s = 0.8 + rand() * 0.6;
      if (!ok(x, z)) continue;
      if (obstacles.some((o) => Math.hypot(o.x - x, o.z - z) < o.r + 0.6)) continue;
      if (baseY === 0 && districts.some((d) => Math.hypot(d.x - x, d.z - z) < d.r + 0.8)) continue;
      obstacles.push({ x, z, r: 0.5 });
      trees.push({ x, z, baseY, s });
      got++;
    }
  };
  districts.forEach((d, i) => {
    const rand = rng(hash32(d.net?.id ?? d.clusters[0]?.gateway?.id ?? `d${i}`));
    // Rim trees only, and none in front of the gateway where the camera looks.
    scatter(rand, d.x, d.z, d.r * 0.5, d.r * 0.78, 120, PLOT_TOP, Math.round(2 + d.r * 0.4), (x, z) => z < d.z + d.r * 0.15);
  });

  const extent = n === 0 ? 8 : ringR + rMax;
  const crand = rng(0x5eed);
  if (n > 0) {
    // A handful of unlabelled houses on the lawn beyond the districts.
    const want = 7;
    for (let t = 0; t < 120 && decor.length < want; t++) {
      const a = crand() * Math.PI * 2;
      const rr = extent + 2.8 + crand() * 6;
      const x = rr * Math.cos(a);
      const z = rr * Math.sin(a);
      if (obstacles.some((o) => Math.hypot(o.x - x, o.z - z) < o.r + 2.4)) continue;
      if (districts.some((d) => Math.hypot(d.x - x, d.z - z) < d.r + 2.6)) continue;
      if (z < 0 && Math.abs(x) < extent * 0.55) continue; // keep the view under the relay clear
      if (z > extent * 0.4) continue; // nothing huge in the foreground
      obstacles.push({ x, z, r: 1.45 });
      const seed = Math.floor(crand() * 1e9);
      decor.push({ x, z, baseY: 0, rot: Math.atan2(-x, -z) + (crand() - 0.5) * 1.2, seed, live: false });
    }
  }
  scatter(crand, 0, 0, extent * 0.2 + 2, extent + 11, 400, 0, n === 0 ? 14 : 22 + Math.round(extent));

  const cpos = { x: -(extent + 4), z: -2 };
  return { districts, consoleNode, consolePos: cpos, decor, trees, extent, ground: extent + 14 };
}
