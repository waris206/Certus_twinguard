import { Network as NetworkType } from '@/types/network';
import { Connector as ConnectorType } from '@/types/connector';
import { Resource as ResourceType } from '@/types/resource';
import type { SceneEdge, SceneNode } from '@/components/scene/types';

/** The same console, networks, connectors and resources the 2D map draws, as the 3D scene's nodes and edges. */
export function toScene(networks: NetworkType[], connectors: ConnectorType[], resources: ResourceType[]) {
  const nodes: SceneNode[] = [{ id: 'console', kind: 'console', label: 'Certus Console', sublabel: 'Control plane' }];
  const edges: SceneEdge[] = [];

  for (const network of networks) {
    const netConnectors = connectors.filter((c) => c.networkId === network._id);
    const netResources = resources.filter((r) => r.networkId === network._id);
    const anyLive = netConnectors.some((c) => c.status);
    nodes.push({ id: `n-${network._id}`, kind: 'network', label: network.name, sublabel: network.location, href: '/networks' });
    edges.push({ from: 'console', to: `n-${network._id}`, live: anyLive });

    for (const c of netConnectors) {
      nodes.push({ id: `c-${c._id}`, kind: 'connector', label: c.name, sublabel: c.ip || 'No IP', enabled: !!c.status, href: '/connectors' });
      edges.push({ from: `n-${network._id}`, to: `c-${c._id}`, live: !!c.status });
    }
    for (const r of netResources) {
      nodes.push({ id: `r-${r._id}`, kind: 'resource', label: r.name, sublabel: r.address, href: '/resources' });
      edges.push({ from: `n-${network._id}`, to: `r-${r._id}`, live: anyLive });
    }
  }
  return { nodes, edges };
}
