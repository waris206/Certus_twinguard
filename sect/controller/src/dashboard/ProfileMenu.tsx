'use client';
import { useEffect, useId, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { User as UserType } from '@/types/user';
import ThemeToggle from '@/components/ThemeToggle';
import { CURSOR_EVENT, readCursorPref, writeCursorPref } from '@/components/cursor/pref';

// One short sentence on what each role can do (the console enforces it server-side).
const ROLE_SUMMARY: Record<string, string> = {
  superadmin: 'Manage networks, connectors and resources, and create or edit any user, Admins included.',
  admin: 'Manage networks, connectors, resources, groups and policies, and users who are Managers or Members.',
  manager: 'Manage networks, connectors and resources, and add or edit Members. Policies and groups are read-only.',
};

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export default function ProfileMenu() {
  const { data: session } = useSession({ required: true });
  const user = session?.user as unknown as UserType;
  const [open, setOpen] = useState(false);
  const [fx, setFx] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  // Cursor Effects preference (localStorage `sect-cursor`, on by default).
  useEffect(() => {
    const sync = () => setFx(readCursorPref());
    sync();
    window.addEventListener(CURSOR_EVENT, sync);
    return () => window.removeEventListener(CURSOR_EVENT, sync);
  }, []);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  if (!user) return null;

  const initial = (user.name?.[0] ?? user.email?.[0] ?? '?').toUpperCase();
  const summary = ROLE_SUMMARY[user.role];

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(e) => {
        // Tabbing out of the popover closes it.
        if (open && !rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={`Account: ${user.name || user.email}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-[color:var(--grad-a)] to-[color:var(--grad-b)] text-sm font-semibold text-[#04130E] shadow-[0_0_0_2px_var(--line-strong)] transition-shadow hover:shadow-[0_0_0_2px_var(--accent),0_0_18px_-2px_var(--glow)]"
      >
        {user.image ? (
          <Image src={user.image} alt="" className="h-9 w-9 object-cover" width={36} height={36} />
        ) : (
          <span aria-hidden="true">{initial}</span>
        )}
      </button>

      {open && (
        <div
          id={panelId}
          ref={panelRef}
          role="dialog"
          aria-label="Account"
          tabIndex={-1}
          className="popover absolute right-0 top-full z-50 mt-2 w-[300px] max-w-[calc(100vw-32px)] p-4 focus:outline-none"
        >
          <p className="truncate font-medium text-ink">{user.name}</p>
          <p className="truncate text-secondary text-ink-2">{user.email}</p>
          <p className="mt-3"><span className="tag">{titleCase(user.role)}</span></p>
          {summary && <p className="mt-1.5 text-secondary text-ink">{summary}</p>}

          <div className="mt-4">
            <p className="section-label mb-1.5">Appearance</p>
            <ThemeToggle />
          </div>

          <div className="mt-3">
            <button
              type="button"
              role="switch"
              aria-checked={fx}
              onClick={() => writeCursorPref(!fx)}
              className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl px-1 text-left"
            >
              <span>
                <span className="block text-sm font-medium text-ink">Cursor Effects</span>
                <span className="block text-secondary text-ink-2">Ember glow, ring and click sparks</span>
              </span>
              <span className="switch" data-on={fx} aria-hidden="true" />
            </button>
          </div>

          <div className="mt-3 border-t border-line pt-2">
            <Link href="/api/auth/signout" className="nav-item is-danger">Sign Out</Link>
          </div>
        </div>
      )}
    </div>
  );
}
