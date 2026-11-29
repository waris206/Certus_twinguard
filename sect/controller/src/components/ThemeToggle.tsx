'use client'
import { useEffect, useState } from 'react';

type Appearance = 'light' | 'dark' | 'system';

const OPTIONS: { value: Appearance; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

/**
 * Appearance setting: Light, Dark (the default) or System. The choice lives in
 * localStorage ('sect-theme') and is mirrored on <html data-theme>; 'system'
 * lets CSS follow the OS. public/theme-init.js applies it before first paint.
 */
export default function ThemeToggle() {
  const [value, setValue] = useState<Appearance>('dark');

  useEffect(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem('sect-theme'); } catch { /* ignore */ }
    if (stored === 'light' || stored === 'system') setValue(stored);
  }, []);

  const choose = (next: Appearance) => {
    setValue(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('sect-theme', next);
    } catch { /* private mode: the choice just won't persist */ }
  };

  // Arrow keys move the selection, as in a native radio group.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = OPTIONS.findIndex((o) => o.value === value);
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % OPTIONS.length;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + OPTIONS.length) % OPTIONS.length;
    if (next === -1) return;
    e.preventDefault();
    choose(OPTIONS[next].value);
    (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };

  return (
    <div role="radiogroup" aria-label="Appearance" className="seg w-full" onKeyDown={onKeyDown}>
      {OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          onClick={() => choose(o.value)}
          className="flex-1"
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
