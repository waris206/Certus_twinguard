import React from 'react';

type StatusDotProps = {
  ok: boolean;
  pulse?: boolean;
  label?: string;
};

/**
 * The single way status is shown anywhere in the console: a dot plus a word,
 * never colour alone. Defaults to Online / Offline; pass `label` for anything
 * more specific ("Enabled", "Active").
 */
export default function StatusDot({ ok, pulse, label }: StatusDotProps) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`status-dot ${ok ? 'status-dot-ok' : 'status-dot-down'} ${ok && pulse ? 'status-dot-live' : ''}`} aria-hidden="true" />
      <span className="text-secondary text-ink-2">{label ?? (ok ? 'Online' : 'Offline')}</span>
    </span>
  );
}
