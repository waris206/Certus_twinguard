'use client';
import { useEffect, useRef } from 'react';
import { SidebarItems } from './SidebarItems';
import { SidebarHeader } from './SidebarHeader';
import { useDashboardContext } from '../Provider';

// Always visible at 1024px and up; an off-canvas drawer below that.
export function Sidebar() {
  const { isOpen } = useDashboardContext();
  const ref = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);

  // Drawer focus: into the drawer on open, back to the menu button on close.
  useEffect(() => {
    if (isOpen) {
      ref.current?.querySelector<HTMLElement>('a')?.focus();
    } else if (wasOpen.current) {
      document.getElementById('open-navigation')?.focus();
    }
    wasOpen.current = !!isOpen;
  }, [isOpen]);

  return (
    <aside id="sidebar" ref={ref} className="sidebar" data-open={!!isOpen}>
      <SidebarHeader />
      <SidebarItems />
    </aside>
  );
}
