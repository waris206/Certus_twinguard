'use client'
import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Network as NetworkType } from '@/types/network';
import { Connector as ConnectorType } from '@/types/connector';
import { Resource as ResourceType } from '@/types/resource';
import EmptyState from '@/components/ui/EmptyState';
import { layoutTopology, buildAdjacency, TopoNode, NODE_W, NODE_H, VIEW_W, COL_X } from './layout';

const KIND_LABEL: Record<TopoNode['kind'], string> = {
  controller: 'Console',
  network: 'Network',
  connector: 'Connector',
  resource: 'Resource',
};

const COLUMNS: { kind: TopoNode['kind']; heading: string }[] = [
  { kind: 'controller', heading: 'Console' },
  { kind: 'network', heading: 'Networks' },
  { kind: 'connector', heading: 'Connectors' },
  { kind: 'resource', heading: 'Resources' },
];

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function edgePath(from: TopoNode, to: TopoNode) {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + NODE_H / 2;
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
}

type TopologyViewProps = {
  networks: NetworkType[];
  connectors: ConnectorType[];
  resources: ResourceType[];
  loaded: boolean;
};

/** Living map of the mesh: console to networks to connectors and resources. Data comes from useTopologyData. */
export default function TopologyView({ networks, connectors, resources, loaded }: TopologyViewProps) {
  const router = useRouter();
  const [hoverId, setHoverId] = useState<string | null>(null);

  const { nodes, edges, height } = useMemo(
    () => layoutTopology(networks, connectors, resources),
    [networks, connectors, resources],
  );
  const adjacency = useMemo(() => buildAdjacency(edges), [edges]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const dimmed = (id: string) =>
    hoverId !== null && !(adjacency.get(hoverId)?.has(id) ?? id === hoverId);

  const enabledCount = connectors.filter((c) => c.status).length;
  const summary = `${networks.length} ${networks.length === 1 ? 'network' : 'networks'}, `
    + `${connectors.length} ${connectors.length === 1 ? 'connector' : 'connectors'} (${enabledCount} enabled), `
    + `${resources.length} ${resources.length === 1 ? 'resource' : 'resources'}.`;

  const nodeLabel = (node: TopoNode) => {
    const status = node.kind === 'connector' ? `, ${node.ok ? 'enabled' : 'disabled'}` : '';
    return `${KIND_LABEL[node.kind]} ${node.label}${status}, ${node.sub}`;
  };

  const open = (node: TopoNode) => router.push(node.href);

  return (
    <section id="trust-map" className="card scroll-mt-24 p-5 sm:p-6" aria-labelledby="trust-map-title">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
        <h2 id="trust-map-title" className="text-title text-ink">Trust Map</h2>
        <div className="flex items-center gap-4 text-secondary text-ink-2">
          <span className="flex items-center gap-1.5"><span className="status-dot status-dot-ok" aria-hidden="true" /> Enabled</span>
          <span className="flex items-center gap-1.5"><span className="status-dot status-dot-down" aria-hidden="true" /> Disabled</span>
          <span className="flex items-center gap-1.5">
            <svg width="20" height="8" viewBox="0 0 20 8" aria-hidden="true">
              <path d="M0 4h20" stroke="var(--accent)" strokeWidth="1.5" strokeDasharray="4 4" fill="none" />
            </svg>
            Live path
          </span>
        </div>
      </div>
      <p className="mb-4 text-secondary text-ink-2">The path from the console to each resource. Select a node to open its page.</p>

      {!loaded ? (
        <div className="h-40 animate-pulse rounded-2xl bg-fill" />
      ) : networks.length === 0 ? (
        <EmptyState
          bare
          variant="networks"
          title="Nothing on the map yet"
          hint="Create a network and the map will draw itself here."
        />
      ) : (
        <>
          <p className="sr-only">{summary}</p>
          {/* 640px and up: the map scales to the card. Below that the same data is a nested list. */}
          <svg
            viewBox={`0 0 ${VIEW_W} ${height}`}
            className="hidden h-auto w-full sm:block"
            role="group"
            aria-label="Trust Map: console, networks, connectors and resources"
            onMouseLeave={() => setHoverId(null)}
          >
            {COLUMNS.map((c) => (
              <text key={c.kind} x={COL_X[c.kind]} y={22} fill="var(--ink-2)" fontSize="12" fontWeight="500">
                {c.heading}
              </text>
            ))}

            {edges.map((edge, i) => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              const highlight = hoverId !== null
                && (adjacency.get(hoverId)?.has(edge.from) ?? false)
                && (adjacency.get(hoverId)?.has(edge.to) ?? false)
                && (edge.from === hoverId || edge.to === hoverId);
              const d = edgePath(from, to);
              const opacity = hoverId === null ? 1 : highlight ? 1 : 0.15;
              return (
                <g key={i} style={{ opacity, transition: 'opacity .2s ease' }}>
                  {edge.live && <path d={d} className="topo-edge-glow" />}
                  <path
                    d={d}
                    className={`topo-edge ${edge.live ? 'topo-edge-live' : ''}`}
                    style={{ strokeWidth: highlight ? 1.8 : undefined }}
                  />
                </g>
              );
            })}

            {nodes.map((node) => {
              const isConnector = node.kind === 'connector';
              const monoSub = isConnector || node.kind === 'resource';
              return (
                <g
                  key={node.id}
                  className="topo-node"
                  style={{ opacity: dimmed(node.id) ? 0.3 : 1 }}
                  onMouseEnter={() => setHoverId(node.id)}
                  onFocus={() => setHoverId(node.id)}
                  onBlur={() => setHoverId(null)}
                  onClick={() => open(node)}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      open(node);
                    }
                  }}
                  role="link"
                  aria-label={nodeLabel(node)}
                >
                  <rect x={node.x} y={node.y} width={NODE_W} height={NODE_H} rx={14} />
                  <text x={node.x + 12} y={node.y + 20} fill="var(--ink)" fontSize="13" fontWeight="500">
                    {clip(node.label, 22)}
                  </text>
                  {isConnector ? (
                    <>
                      <circle cx={node.x + 16} cy={node.y + 34} r={4} fill={node.ok ? 'var(--ok)' : 'var(--danger)'} />
                      <text x={node.x + 26} y={node.y + 38} fill="var(--ink-2)" fontSize="12">
                        {node.ok ? 'Enabled' : 'Disabled'}
                      </text>
                      <text x={node.x + 86} y={node.y + 38} fill="var(--ink-2)" fontSize="12" className="mono">
                        {clip(node.sub, 14)}
                      </text>
                    </>
                  ) : (
                    <text
                      x={node.x + 12}
                      y={node.y + 38}
                      fill="var(--ink-2)"
                      fontSize="12"
                      className={monoSub ? 'mono' : undefined}
                    >
                      {clip(node.sub, monoSub ? 22 : 28)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          <ul className="space-y-4 sm:hidden">
            {networks.map((network) => (
              <li key={network._id}>
                <Link href="/networks" className="block rounded-xl px-2 py-1 hover:bg-fill">
                  <span className="block font-medium text-ink">{network.name}</span>
                  <span className="block text-secondary text-ink-2">{network.location}</span>
                </Link>
                <ul className="ml-3 border-l border-line pl-3">
                  {connectors.filter((c) => c.networkId === network._id).map((c) => (
                    <li key={c._id}>
                      <Link href="/connectors" className="flex min-h-[44px] items-center justify-between gap-3 rounded-xl px-2 hover:bg-fill">
                        <span className="min-w-0">
                          <span className="block truncate text-sm text-ink">{c.name}</span>
                          <span className="mono block truncate text-secondary text-ink-2">{c.ip || 'No IP'}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-secondary text-ink-2">
                          <span className={`status-dot ${c.status ? 'status-dot-ok' : 'status-dot-down'}`} aria-hidden="true" />
                          {c.status ? 'Enabled' : 'Disabled'}
                        </span>
                      </Link>
                    </li>
                  ))}
                  {resources.filter((r) => r.networkId === network._id).map((r) => (
                    <li key={r._id}>
                      <Link href="/resources" className="flex min-h-[44px] flex-col justify-center rounded-xl px-2 hover:bg-fill">
                        <span className="truncate text-sm text-ink">{r.name}</span>
                        <span className="mono truncate text-secondary text-ink-2">{r.address}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
