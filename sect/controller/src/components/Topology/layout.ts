import { Network as NetworkType } from '@/types/network';
import { Connector as ConnectorType } from '@/types/connector';
import { Resource as ResourceType } from '@/types/resource';

export type TopoNode = {
  id: string;
  kind: 'controller' | 'network' | 'connector' | 'resource';
  label: string;
  sub: string;
  x: number;
  y: number;
  ok?: boolean; // connectors only: enabled/disabled
  href: string;
};

export type TopoEdge = {
  from: string;
  to: string;
  live: boolean; // animate dash flow when the connector is enabled
};

export const NODE_W = 188;
export const NODE_H = 48;
export const VIEW_W = 984;
/** Space above the first band for the column headings. */
export const HEADER_H = 40;

export const COL_X = { controller: 16, network: 264, connector: 524, resource: 776 };
const ROW_H = 60;
const BAND_GAP = 24;

/**
 * Deterministic three-column band layout: the controller sits left, each
 * network gets a horizontal band on the right sized to fit its connectors
 * and resources stacked in their own columns. No force simulation — the
 * same data always renders the same picture.
 */
export function layoutTopology(
  networks: NetworkType[],
  connectors: ConnectorType[],
  resources: ResourceType[],
): { nodes: TopoNode[]; edges: TopoEdge[]; height: number } {
  const nodes: TopoNode[] = [];
  const edges: TopoEdge[] = [];

  let y = HEADER_H;

  for (const network of networks) {
    const netConnectors = connectors.filter((c) => c.networkId === network._id);
    const netResources = resources.filter((r) => r.networkId === network._id);
    const bandRows = Math.max(netConnectors.length, netResources.length, 1);
    const bandH = bandRows * ROW_H;
    const bandCenter = y + bandH / 2 - NODE_H / 2;

    nodes.push({
      id: `n-${network._id}`,
      kind: 'network',
      label: network.name,
      sub: network.location,
      x: COL_X.network,
      y: bandCenter,
      href: '/networks',
    });
    edges.push({ from: 'controller', to: `n-${network._id}`, live: netConnectors.some((c) => c.status) });

    netConnectors.forEach((c, i) => {
      const cy = y + i * ROW_H + (bandH - netConnectors.length * ROW_H) / 2;
      nodes.push({
        id: `c-${c._id}`,
        kind: 'connector',
        label: c.name,
        sub: c.ip || 'no IP',
        x: COL_X.connector,
        y: cy,
        ok: !!c.status,
        href: '/connectors',
      });
      edges.push({ from: `n-${network._id}`, to: `c-${c._id}`, live: !!c.status });
    });

    netResources.forEach((r, i) => {
      const ry = y + i * ROW_H + (bandH - netResources.length * ROW_H) / 2;
      nodes.push({
        id: `r-${r._id}`,
        kind: 'resource',
        label: r.name,
        sub: r.address,
        x: COL_X.resource,
        y: ry,
        href: '/resources',
      });
      // Resources are reachable through the network's connectors; the edge
      // is drawn from the network so the picture matches the data model.
      edges.push({ from: `n-${network._id}`, to: `r-${r._id}`, live: netConnectors.some((c) => c.status) });
    });

    y += bandH + BAND_GAP;
  }

  const height = Math.max(y - BAND_GAP + 20, HEADER_H + NODE_H + 20);

  nodes.push({
    id: 'controller',
    kind: 'controller',
    label: 'Certus Console',
    sub: 'Control plane',
    x: COL_X.controller,
    y: height / 2 - NODE_H / 2,
    href: '/',
  });

  return { nodes, edges, height };
}

/** node id → set of node ids in its connected subgraph (one hop each way). */
export function buildAdjacency(edges: TopoEdge[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set([a]));
    adj.get(a)!.add(b);
  };
  for (const e of edges) {
    add(e.from, e.to);
    add(e.to, e.from);
  }
  return adj;
}
