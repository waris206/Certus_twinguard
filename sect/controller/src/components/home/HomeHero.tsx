'use client'
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import type { Network as NetworkType } from '@/types/network';
import type { Connector as ConnectorType } from '@/types/connector';
import type { Resource as ResourceType } from '@/types/resource';
import type { ActivityItem } from '@/hooks/useActivityFeed';
import type { ScenePulse } from '@/components/scene/types';
import { toScene } from '@/components/Topology/sceneData';
import { formatActivity } from '@/components/activityFormat';
import CountUp from '@/components/ui/CountUp';
import useMediaQuery from '@/components/ui/useMediaQuery';
import { ChevronRightIcon } from '@/components/icons/Icons';

// Three.js only ever loads through here, after the page is interactive.
const TrustScene = dynamic(() => import('@/components/scene/TrustScene'), { ssr: false, loading: () => null });

export type HomeStats = {
  noOfNetworks: number;
  enabledConnectors: number;
  noofResources: number;
  noOfUserPolicies: number;
  noOfGroupPolicies: number;
};

type Props = {
  stats: HomeStats;
  statsLoading: boolean;
  networks: NetworkType[];
  connectors: ConnectorType[];
  resources: ResourceType[];
  feed: ActivityItem[];
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const feedKey = (a: ActivityItem) => a._id ?? `${a.createdAt}|${a.action}|${a.message}`;
// Anything older than this when it first appears in the feed is history, not news.
const FRESH_MS = 120_000;
const BANNER_MS = 4000;

/** The home hero: live status, the 3D trust scene behind it, and the real numbers underneath. */
export default function HomeHero({ stats, statsLoading, networks, connectors, resources, feed }: Props) {
  const router = useRouter();
  const wide = useMediaQuery('(min-width: 768px)');
  const [sceneOk, setSceneOk] = useState(true);
  const [pulse, setPulse] = useState<ScenePulse | null>(null);
  const [banner, setBanner] = useState<{ id: string; text: string; word: string; tone: 'danger' | 'warn' } | null>(null);

  const { nodes, edges } = useMemo(() => toScene(networks, connectors, resources), [networks, connectors, resources]);

  // New trust-engine decisions only. The first batch of rows is the baseline (history); rows that show up
  // after that, and are recent, play the moment once. Nothing pulses for old rows on page load.
  const seen = useRef<Set<string> | null>(null);
  const feedRef = useRef(feed);
  feedRef.current = feed;
  useEffect(() => {
    const t = setTimeout(() => {
      if (seen.current === null) seen.current = new Set(feedRef.current.map(feedKey));
    }, 2500);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (seen.current === null) {
      if (feed.length === 0) return;
      seen.current = new Set(feed.map(feedKey));
      return;
    }
    for (const item of feed) {
      const key = feedKey(item);
      if (seen.current.has(key)) continue;
      seen.current.add(key);
      if (item.action !== 'cte.decision') continue;
      const age = item.createdAt ? Date.now() - new Date(item.createdAt).getTime() : 0;
      if (age > FRESH_MS) continue;
      const display = formatActivity(item);
      if (!display?.status) continue;
      const revoke = display.status.word === 'Revoked';
      setPulse({ kind: revoke ? 'revoke' : 'challenge', at: Date.now() });
      setBanner({ id: key, text: display.text, word: display.status.word, tone: display.status.tone });
    }
  }, [feed]);
  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), BANNER_MS);
    return () => clearTimeout(t);
  }, [banner]);

  const status = statsLoading
    ? ' '
    : stats.noOfNetworks === 0
      ? 'Set up your first network to begin.'
      : `${plural(stats.enabledConnectors, 'gateway', 'gateways')} guarding ${plural(stats.noofResources, 'resource', 'resources')} across ${plural(stats.noOfNetworks, 'network', 'networks')}.`;

  const goToMap = () => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById('trust-map')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };

  const cells = [
    { label: 'Networks', value: stats.noOfNetworks },
    { label: 'Gateways enabled', value: stats.enabledConnectors },
    { label: 'Resources', value: stats.noofResources },
    { label: 'Policies', value: stats.noOfUserPolicies + stats.noOfGroupPolicies },
  ];

  const enabledCount = connectors.filter((c) => c.status).length;
  const sceneSummary = `A 3D picture of your mesh: the console, ${plural(networks.length, 'network', 'networks')}, `
    + `${plural(connectors.length, 'connector', 'connectors')} (${enabledCount} enabled) and ${plural(resources.length, 'resource', 'resources')}.`;

  return (
    <section className="night hero-band flex min-h-[440px] flex-col rounded-[28px] md:min-h-[540px]" aria-labelledby="home-title">
      <div className="hero-band-grid" aria-hidden="true" />

      {wide && sceneOk && (
        <div className="absolute inset-0" aria-hidden="true">
          <TrustScene
            mode="live"
            nodes={nodes}
            edges={edges}
            pulse={pulse}
            onNodeSelect={(node) => { if (node.href) router.push(node.href); }}
            onUnavailable={() => setSceneOk(false)}
            className="h-full w-full"
          />
        </div>
      )}
      <div className="hero-scrim" aria-hidden="true" />
      <p className="sr-only">{sceneSummary}</p>

      {banner && (
        <div className="absolute right-4 top-4 z-20 max-w-[calc(100%-2rem)] sm:right-6 sm:top-6">
          <div key={banner.id} className="hero-banner" role="status">
            <span className={`status-dot ${banner.tone === 'danger' ? 'status-dot-down' : 'status-dot-warn'}`} aria-hidden="true" />
            <span className="min-w-0 truncate text-[13px] font-medium text-ink">{banner.text}</span>
          </div>
        </div>
      )}

      <div className="pointer-events-none relative z-10 flex flex-1 flex-col justify-center gap-5 px-6 py-10 sm:px-10 md:max-w-[62%] md:py-14">
        <span className="chip chip-live self-start">Live</span>
        <h1 id="home-title" className="hero-title">
          Every request<br />
          <span className="accent-text">earns its way in.</span>
        </h1>
        <p className="min-h-[24px] max-w-md text-base leading-6 text-ink-2">{status}</p>
        <div className="pointer-events-auto flex flex-wrap items-center gap-3">
          <button type="button" className="btn-primary btn-lg" onClick={goToMap}>
            Open Trust Map <ChevronRightIcon />
          </button>
          <Link href="/policies" className="btn-secondary btn-lg">New Policy</Link>
        </div>
      </div>

      <dl className="stat-row relative z-10">
        {cells.map((c) => (
          <div key={c.label} className="stat-cell flex flex-col-reverse">
            <dt className="text-[13px] text-ink-2">{c.label}</dt>
            <dd className="stat-num">
              {statsLoading ? <span className="inline-block h-8 w-12 animate-pulse rounded-lg bg-fill-2 align-middle" aria-hidden="true" /> : <CountUp value={c.value} />}
              {statsLoading && <span className="sr-only">Loading</span>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
