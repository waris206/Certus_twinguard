import React from 'react';
import Illustration, { IllustrationVariant } from '@/components/illustrations/Illustrations';
import CountUp from '@/components/ui/CountUp';

type PageHeaderProps = {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
  meta?: React.ReactNode;
  /** Chip above the title, normally the sidebar group the page lives in. */
  eyebrow?: string;
  /** Line-art illustration on the right of the band. */
  art?: IllustrationVariant;
  /** Real counts the page already has; each shows as a pill. */
  stats?: { label: string; value: number }[];
  /** Shown in mint after a one-word title. Pass only a real count, once loaded. */
  count?: number;
};

/**
 * Hero band for every console page. It is always night (the .night scope), even in the light theme:
 * chip, a two-tone title, the description, stat pills, the primary action and a large line-art picture.
 */
export default function PageHeader({ title, subtitle, actions, meta, eyebrow, art, stats, count }: PageHeaderProps) {
  const [first, ...rest] = title.split(' ');
  return (
    <header className="night hero-band mb-6 min-h-[190px]">
      <div className="hero-band-grid" aria-hidden="true" />
      {art && (
        <div className="pointer-events-none absolute bottom-0 right-4 hidden h-[176px] w-[236px] text-accent md:block" aria-hidden="true">
          <Illustration variant={art} className="ill-glow h-full w-full" />
        </div>
      )}
      <div className="relative flex flex-col gap-3 p-6 sm:p-8 md:max-w-[68%]">
        {eyebrow && <span className="chip self-start">{eyebrow}</span>}
        <div className="min-w-0">
          <h1 className="hero-title hero-title-sm">
            {first}
            {rest.length > 0 ? (
              <> <span className="accent-text">{rest.join(' ')}</span></>
            ) : count !== undefined ? (
              <> <span className="accent-text" aria-hidden="true">{count}</span></>
            ) : (
              <span className="accent-text" aria-hidden="true">.</span>
            )}
          </h1>
          {subtitle && <p className="mt-2 max-w-xl text-[15px] leading-6 text-ink-2">{subtitle}</p>}
        </div>
        {(stats?.length || meta) && (
          <div className="flex flex-wrap items-center gap-2">
            {stats?.map((s) => (
              <span key={s.label} className="stat-pill">
                <b><CountUp value={s.value} /></b>
                {s.label}
              </span>
            ))}
            {meta && <span className="stat-pill">{meta}</span>}
          </div>
        )}
      </div>
      {actions && (
        <div className="relative flex flex-wrap items-center gap-2 px-6 pb-6 sm:px-8 md:absolute md:right-8 md:top-7 md:z-10 md:p-0">
          {actions}
        </div>
      )}
    </header>
  );
}
