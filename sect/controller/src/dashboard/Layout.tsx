import React from 'react';
import { TopBar } from './TopBar';
import { Overlay } from './Overlay';
import { Sidebar } from './sidebar/Sidebar';
import { DashboardProvider } from './Provider';
import { ToastProvider } from '@/components/ui/Toast';
import CommandPalette from '@/components/CommandPalette/CommandPalette';
import ScrollProgress from './ScrollProgress';
import PageTransition from './PageTransition';

type LayoutProps = {
  children: React.ReactNode;
};

export function DashboardLayout(props: LayoutProps) {
  return (
    <DashboardProvider>
      <ToastProvider>
        <ScrollProgress />
        <CommandPalette />
        <Overlay />
        <Sidebar />
        {/* The sidebar floats 12px from the edge: 232px wide plus a 12px gap on each side. */}
        <div className="flex min-h-screen flex-col lg:pl-[256px]">
          {/* The wrapper lets clicks through; only the glass pill itself catches them. */}
          <div className="pointer-events-none sticky top-3 z-20 mx-auto w-full max-w-[1200px] px-4 pt-3 lg:px-8">
            <TopBar />
          </div>
          <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[1200px] flex-1 px-4 pb-16 pt-6 focus:outline-none lg:px-8">
            <PageTransition>{props.children}</PageTransition>
          </main>
        </div>
      </ToastProvider>
    </DashboardProvider>
  );
}
