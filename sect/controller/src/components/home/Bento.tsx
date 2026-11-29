'use client'
import Link from 'next/link';
import Illustration, { IllustrationVariant } from '@/components/illustrations/Illustrations';
import CountUp from '@/components/ui/CountUp';
import Reveal from '@/components/ui/Reveal';
import { ChevronRightIcon } from '@/components/icons/Icons';

export type BentoStats = {
  noOfNetworks: number; noOConnectors: number; enabledConnectors: number; noofResources: number;
  users: number; managers: number; admins: number;
  noOfGroups: number; noOfUserPolicies: number; noOfGroupPolicies: number;
};

type Tile = { label: string; note?: string; value: number; href: string; art: IllustrationVariant; cls: string; big?: boolean };

/** Same links and numbers as the old inventory list, laid out as a bento: some tiles bigger, each with its own line art. */
export default function Bento({ stats, loading }: { stats: BentoStats; loading: boolean }) {
  const groups: { heading: string; grid: string; tiles: Tile[] }[] = [
    {
      heading: 'Connectivity',
      grid: 'md:grid-rows-2',
      tiles: [
        { label: 'Networks', value: stats.noOfNetworks, href: '/networks', art: 'network', big: true, cls: 'col-span-2 md:col-span-3 md:row-span-2' },
        { label: 'Connectors', note: `${stats.enabledConnectors} enabled`, value: stats.noOConnectors, href: '/connectors', art: 'connector', cls: 'col-span-1 md:col-span-3' },
        { label: 'Resources', value: stats.noofResources, href: '/resources', art: 'resource', cls: 'col-span-1 md:col-span-3' },
      ],
    },
    {
      heading: 'People',
      grid: 'md:grid-rows-2',
      tiles: [
        { label: 'Members', value: stats.users, href: '/users', art: 'users', big: true, cls: 'col-span-2 md:col-span-2 md:row-span-2' },
        { label: 'Managers', value: stats.managers, href: '/users', art: 'badge', cls: 'col-span-1 md:col-span-4' },
        { label: 'Admins', value: stats.admins, href: '/users', art: 'key', cls: 'col-span-1 md:col-span-4' },
      ],
    },
    {
      heading: 'Access',
      grid: 'md:grid-rows-2',
      tiles: [
        { label: 'Groups', value: stats.noOfGroups, href: '/groups', art: 'groups', cls: 'col-span-2 md:col-span-4' },
        { label: 'User Policies', value: stats.noOfUserPolicies, href: '/policies', art: 'policy', big: true, cls: 'col-span-1 md:col-span-2 md:row-span-2' },
        { label: 'Group Policies', value: stats.noOfGroupPolicies, href: '/policies', art: 'policy', cls: 'col-span-1 md:col-span-4' },
      ],
    },
  ];

  return (
    <div className="space-y-7" role="group" aria-label="Inventory">
      {groups.map((g, gi) => (
        <Reveal key={g.heading} delay={gi * 80} as="section">
          <h2 className="mb-3 px-1 font-display text-lg font-semibold text-ink">{g.heading}</h2>
          <div className={`grid grid-cols-2 gap-3 md:grid-cols-6 md:gap-4 ${g.grid}`}>
            {g.tiles.map((t) => (
              <Link
                key={t.label}
                href={t.href}
                data-tilt
                className={`card card-hover tile ${t.big ? 'tile-lg' : ''} ${t.cls}`}
              >
                <Illustration variant={t.art} weight="sm" className="tile-art" />
                <span className="relative">
                  <span className="block text-sm font-medium text-ink-2">{t.label}</span>
                  <span className="mt-1 flex items-end gap-3">
                    <span className="tile-num">
                      {loading ? <span className="inline-block h-9 w-14 animate-pulse rounded-lg bg-fill-2" aria-hidden="true" /> : <CountUp value={t.value} />}
                      {loading && <span className="sr-only">Loading</span>}
                    </span>
                    {t.note && !loading && <span className="pb-1 text-secondary text-ink-2">{t.note}</span>}
                    <ChevronRightIcon className="tile-chevron mb-1.5 ml-auto" />
                  </span>
                </span>
              </Link>
            ))}
          </div>
        </Reveal>
      ))}
    </div>
  );
}
