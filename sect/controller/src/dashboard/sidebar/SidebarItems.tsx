'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { home, groups, SidebarPage } from './data';

type Box = { x: number; y: number; w: number; h: number };

export function SidebarItems() {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);
  const [box, setBox] = useState<Box | null>(null);

  // Measure the active link; the indicator slides to it with a spring transition.
  const measure = useCallback(() => {
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    setBox(active ? { x: active.offsetLeft, y: active.offsetTop, w: active.offsetWidth, h: active.offsetHeight } : null);
  }, []);

  useEffect(() => {
    measure();
    window.addEventListener('resize', measure);
    document.fonts?.ready.then(measure);
    return () => window.removeEventListener('resize', measure);
  }, [pathname, measure]);

  const item = (page: SidebarPage) => (
    <li key={page.link}>
      <Link
        href={page.link}
        className="nav-item"
        aria-current={page.link === pathname ? 'page' : undefined}
      >
        {page.icon}
        <span className="truncate">{page.title}</span>
      </Link>
    </li>
  );

  return (
    <nav ref={navRef} aria-label="Main" className="relative isolate min-h-0 flex-1 overflow-y-auto px-3 pb-4">
      <span
        className="nav-indicator"
        aria-hidden="true"
        style={box
          ? { width: box.w, height: box.h, transform: `translate(${box.x}px, ${box.y}px)`, opacity: 1 }
          : { width: 0, height: 0, opacity: 0 }}
      />
      <ul>{item(home)}</ul>
      {groups.map((group) => (
        <div key={group.label} className="mt-5">
          <p className="section-label px-3 pb-1.5">{group.label}</p>
          <ul className="space-y-0.5">{group.pages.map(item)}</ul>
        </div>
      ))}
    </nav>
  );
}
