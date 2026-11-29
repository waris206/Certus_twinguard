'use client';
import { useEffect, useState } from 'react';
import { useDashboardContext } from './Provider';
import { MenuIcon, SearchIcon } from '@/components/icons/Icons';
import ProfileMenu from './ProfileMenu';

export function TopBar() {
  const { isOpen, openSidebar } = useDashboardContext();

  // Detected after mount so server and first client render match.
  const [shortcut, setShortcut] = useState('');
  useEffect(() => {
    setShortcut(/Mac|iPhone|iPad/i.test(navigator.userAgent) ? '⌘K' : 'Ctrl K');
  }, []);

  const openPalette = () => window.dispatchEvent(new Event('open-command-palette'));

  return (
    <header className="topbar pointer-events-auto w-full">
      <button
        id="open-navigation"
        type="button"
        onClick={openSidebar}
        aria-label="Open navigation"
        aria-expanded={!!isOpen}
        aria-controls="sidebar"
        className="btn-icon lg:hidden"
      >
        <MenuIcon />
      </button>
      <span className="font-display text-base font-semibold text-ink lg:hidden">Certus</span>

      {/* Desktop: a quiet search pill. Narrow screens: an icon button. */}
      <button
        type="button"
        onClick={openPalette}
        className="hidden h-9 w-full max-w-[380px] items-center gap-2 rounded-full bg-fill px-4 text-left text-ink-2 shadow-[inset_0_0_0_1px_var(--line)] transition-colors hover:bg-fill-2 lg:flex"
      >
        <SearchIcon />
        <span className="flex-1 text-sm">Search</span>
        {shortcut && <span className="kbd" aria-hidden="true">{shortcut}</span>}
      </button>

      <div className="ml-auto flex items-center gap-1">
        <button type="button" onClick={openPalette} aria-label="Search" className="btn-icon lg:hidden">
          <SearchIcon />
        </button>
        <ProfileMenu />
      </div>
    </header>
  );
}
