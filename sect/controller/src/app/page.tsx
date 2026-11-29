"use client"
import { useState, useEffect, useCallback } from "react";
import useLiveUpdates from "@/hooks/useLiveUpdates";
import useActivityFeed from "@/hooks/useActivityFeed";
import useTopologyData from "@/components/Topology/useTopologyData";
import ActivityPulse from "@/components/ActivityPulse";
import TopologyView from "@/components/Topology/TopologyView";
import HomeHero from "@/components/home/HomeHero";
import SetupCard from "@/components/home/SetupCard";
import Bento from "@/components/home/Bento";
import Reveal from "@/components/ui/Reveal";

export default function Home() {
  type Stat = {
    userRole: string,

    noOConnectors: number,
    enabledConnectors: number,

    users: number,
    admins: number,
    managers: number,

    noofResources: number,
    enabledResources: number,

    noOfGroupPolicies: number,
    noOfUserPolicies: number,

    noOfNetworks: number,
    awsNetworks: number,
    OnpremNetworks: number,

    noOfGroups: number
  };

  const emptyStats: Stat = {
    userRole: '',
    noOConnectors: 0, enabledConnectors: 0,
    users: 0, admins: 0, managers: 0,
    noofResources: 0, enabledResources: 0,
    noOfGroupPolicies: 0, noOfUserPolicies: 0,
    noOfNetworks: 0, awsNetworks: 0, OnpremNetworks: 0,
    noOfGroups: 0,
  };
  const [stats, setstats] = useState<Stat>(emptyStats);
  const [statsLoading, setStatsLoading] = useState(true);

  const fetchStats = useCallback(() => {
    fetch("/api/stats")
      .then(res => res.json())
      .then(data => {
        if (data?.stats) {
          setstats(data.stats);
        }
        setStatsLoading(false);
      })
      .catch(error => {
        console.error("Error fetching stats:", error);
        setStatsLoading(false);
      });
  }, []);
  useEffect(() => {
    fetchStats();
  }, [fetchStats]);
  useLiveUpdates(['users', 'groups', 'networks', 'connectors', 'resources'], fetchStats);

  // One fetch of the mesh feeds the 3D scene and the 2D Trust Map; one activity feed feeds the hero and the panel.
  const topo = useTopologyData();
  const feed = useActivityFeed(20);

  // Setup is "done" once each stage has at least one item; the checklist then disappears.
  const setup = [
    { label: 'Create a network', href: '/networks', done: stats.noOfNetworks > 0 },
    { label: 'Deploy a connector', href: '/connectors', done: stats.noOConnectors > 0 },
    { label: 'Add a resource', href: '/resources', done: stats.noofResources > 0 },
    { label: 'Create a policy', href: '/policies', done: stats.noOfUserPolicies + stats.noOfGroupPolicies > 0 },
  ];
  const nextStep = setup.findIndex((s) => !s.done);
  const showSetup = !statsLoading && nextStep !== -1;

  return (
    <div className="space-y-6">
      <HomeHero
        stats={stats}
        statsLoading={statsLoading}
        networks={topo.networks}
        connectors={topo.connectors}
        resources={topo.resources}
        feed={feed}
      />

      {showSetup && (
        <Reveal>
          <SetupCard steps={setup} nextStep={nextStep} />
        </Reveal>
      )}

      <Bento stats={stats} loading={statsLoading} />

      <Reveal>
        <TopologyView networks={topo.networks} connectors={topo.connectors} resources={topo.resources} loaded={topo.loaded} />
      </Reveal>

      <Reveal>
        <ActivityPulse items={feed} />
      </Reveal>
    </div>
  );
}
