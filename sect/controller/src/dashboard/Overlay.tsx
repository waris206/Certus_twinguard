'use client';
import { useDashboardContext } from './Provider';

// Scrim behind the navigation drawer; only exists below 1024px, where the sidebar is a drawer.
export function Overlay() {
  const { isOpen, closeSidebar } = useDashboardContext();
  if (!isOpen) return null;
  return <div onClick={closeSidebar} className="scrim lg:hidden" aria-hidden="true" />;
}
