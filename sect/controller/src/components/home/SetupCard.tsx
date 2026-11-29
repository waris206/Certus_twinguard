'use client'
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircleIcon, ChevronRightIcon } from '@/components/icons/Icons';

export type SetupStep = { label: string; href: string; done: boolean };

const R = 26;
const C = 2 * Math.PI * R;

/** Shown only while setup is incomplete: a progress ring and the four steps. */
export default function SetupCard({ steps, nextStep }: { steps: SetupStep[]; nextStep: number }) {
  const done = steps.filter((s) => s.done).length;
  // Start empty so the ring draws itself on first paint.
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(done));
    return () => cancelAnimationFrame(id);
  }, [done]);

  return (
    <section className="card" aria-labelledby="setup-title">
      <div className="flex items-center gap-4 px-5 pb-4 pt-5 sm:px-6">
        <svg width="64" height="64" viewBox="0 0 64 64" className="shrink-0 -rotate-90" aria-hidden="true">
          <circle cx="32" cy="32" r={R} fill="none" strokeWidth="5" className="ring-bg" />
          <circle
            cx="32" cy="32" r={R} fill="none" strokeWidth="5" className="ring-fg"
            strokeDasharray={C} strokeDashoffset={C * (1 - shown / steps.length)}
          />
        </svg>
        <div className="min-w-0">
          <h2 id="setup-title" className="text-title text-ink">Finish Setting Up</h2>
          <p className="text-secondary text-ink-2">{done} of {steps.length} done</p>
        </div>
      </div>
      <ol className="divide-y divide-line border-t border-line">
        {steps.map((step, i) => (
          <li key={step.label}>
            <Link
              href={step.href}
              className="group flex min-h-[48px] items-center gap-3 px-5 py-2 transition-colors hover:bg-fill sm:px-6"
              aria-current={i === nextStep ? 'step' : undefined}
            >
              {step.done ? (
                <CheckCircleIcon size={20} className="shrink-0 text-ok" />
              ) : (
                <span className="h-5 w-5 shrink-0 rounded-full border-[1.5px] border-ink-2" aria-hidden="true" />
              )}
              <span className={`flex-1 ${i === nextStep ? 'font-medium text-accent' : step.done ? 'text-ink-2' : 'text-ink'}`}>
                {step.label}
                <span className="sr-only">{step.done ? ', done' : ', not done'}</span>
              </span>
              <ChevronRightIcon className="shrink-0 text-ink-2 transition-transform group-hover:translate-x-1" />
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}
