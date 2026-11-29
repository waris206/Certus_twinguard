'use client'
import { useEffect, useState } from 'react';
import { Network as NetworkType } from '@/types/network';
import { Connector as ConnectorType } from '@/types/connector';
import { Resource as ResourceType } from '@/types/resource';
import useLiveUpdates from '@/hooks/useLiveUpdates';

/** The one fetch behind both the 3D scene and the 2D Trust Map: networks, connectors, resources, kept live. */
export default function useTopologyData() {
  const [networks, setNetworks] = useState<NetworkType[]>([]);
  const [connectors, setConnectors] = useState<ConnectorType[]>([]);
  const [resources, setResources] = useState<ResourceType[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refetch = async () => {
    try {
      const [n, c, r] = await Promise.all([
        fetch('/api/network').then((res) => (res.ok ? res.json() : { networks: [] })),
        fetch('/api/connector').then((res) => (res.ok ? res.json() : { connectors: [] })),
        fetch('/api/resource').then((res) => (res.ok ? res.json() : { resources: [] })),
      ]);
      setNetworks(n.networks || []);
      setConnectors(c.connectors || []);
      setResources(r.resources || []);
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    refetch();
  }, []);

  useLiveUpdates(['networks', 'connectors', 'resources'], refetch);

  return { networks, connectors, resources, loaded };
}
