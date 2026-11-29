'use client';
import React from 'react';
import { usePathname } from 'next/navigation';

/** Content fades in and rises ~12px on every route change (keyed on the path). */
export default function PageTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return <div key={pathname} className="page-enter">{children}</div>;
}
