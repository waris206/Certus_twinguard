'use client'
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ActivityItem } from '@/hooks/useActivityFeed';
import { collapseActivity } from './activityFormat';

// Info is the quiet default; only rows with a status word get a colour of their own.
const TONE = { danger: 'text-danger', warn: 'text-warn' };

function relativeTime(iso?: string, nowMs?: number) {
  if (!iso) return '';
  const diff = Math.max(0, (nowMs ?? Date.now()) - new Date(iso).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Ticks every 10s so relative timestamps stay honest. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** Dashboard panel: newest-first audit feed. The page owns the feed (useActivityFeed) so the hero can watch it too. */
export default function ActivityPulse({ items: feed, maxItems = 8 }: { items: ActivityItem[]; maxItems?: number }) {
  const items = collapseActivity(feed);
  const now = useNow();

  return (
    <section className="card flex h-full flex-col" aria-labelledby="activity-title">
      <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-5 sm:px-6">
        <div className="flex items-center gap-3">
          <h2 id="activity-title" className="text-title text-ink">Activity</h2>
          <span className="chip chip-live !h-6 !text-xs">Live</span>
        </div>
        <Link href="/monitoring" className="-mr-2 inline-flex min-h-[32px] items-center rounded-full px-3 text-secondary font-medium text-accent transition-colors hover:bg-fill">
          View All
        </Link>
      </div>
      {items.length === 0 ? (
        <p className="px-5 pb-6 pt-2 text-sm text-ink-2 sm:px-6">
          Nothing yet. Changes made in the console will show up here as they happen.
        </p>
      ) : (
        <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
          {items.slice(0, maxItems).map(({ entry, display, count }, i) => (
            <li
              key={entry._id ?? `${entry.createdAt}-${i}`}
              className={`row-new px-5 py-3 sm:px-6 ${display.status?.word === 'Revoked' ? 'row-revoked' : ''}`}
            >
              <p className="text-sm text-ink">
                {display.text}
                {count > 1 && <span className="text-secondary text-ink-2"> ×{count}</span>}
              </p>
              <p className="text-secondary text-ink-2">
                {display.status && <span className={`font-medium ${TONE[display.status.tone]}`}>{display.status.word} · </span>}
                {display.actor ? `${display.actor} · ` : ''}{relativeTime(entry.createdAt, now)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
