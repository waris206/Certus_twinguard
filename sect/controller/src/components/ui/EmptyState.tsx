import React from 'react';
import Illustration, { IllustrationVariant } from '@/components/illustrations/Illustrations';

type Variant = 'users' | 'groups' | 'networks' | 'connectors' | 'resources' | 'policies' | 'devices' | 'search';

type EmptyStateProps = {
  variant: Variant;
  title: string;
  hint?: string;
  action?: React.ReactNode;
  bare?: boolean; // no card around it (already inside one)
};

const ART: Record<Exclude<Variant, 'search'>, IllustrationVariant> = {
  users: 'users',
  groups: 'groups',
  networks: 'network',
  connectors: 'connector',
  resources: 'resource',
  policies: 'policy',
  devices: 'device',
};

/** Empty states reuse the hero-band illustrations, larger, with a soft glow behind. */
export default function EmptyState({ variant, title, hint, action, bare }: EmptyStateProps) {
  return (
    <div className={`${bare ? '' : 'card '}flex flex-col items-center gap-2 px-6 py-10 text-center`}>
      <div className="relative mb-2 text-accent" aria-hidden="true">
        <div className="absolute inset-x-6 inset-y-4 rounded-full bg-[var(--glow)] opacity-30 blur-2xl" />
        {variant === 'search' ? (
          <svg
            width="96" height="96" viewBox="0 0 48 48" fill="none" stroke="currentColor"
            strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" className="relative text-ink-2"
          >
            <circle cx="21" cy="21" r="10" />
            <path d="M29 29l9 9" />
          </svg>
        ) : (
          <Illustration variant={ART[variant]} className="relative h-[150px] w-[200px]" />
        )}
      </div>
      <p className="font-display text-lg font-semibold text-ink">{title}</p>
      {hint && <p className="max-w-sm text-secondary text-ink-2">{hint}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
