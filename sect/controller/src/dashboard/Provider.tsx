'use client';
import React from 'react';
import { usePathname } from 'next/navigation';

type DashboardProviderProps = {
  children: React.ReactNode;
};

type ProviderValues = {
  isOpen?: boolean;
  openSidebar?: () => void;
  closeSidebar?: () => void;
};

const Context = React.createContext<ProviderValues>({});

export function DashboardProvider({ children }: DashboardProviderProps) {
  const pathname = usePathname();
  const [isOpen, setIsOpen] = React.useState(false);

  const openSidebar = () => {
    setIsOpen(true);
  };

  const closeSidebar = () => {
    setIsOpen(false);
  };

  // Close the drawer on navigation.
  React.useEffect(() => {
    setIsOpen(false);
  }, [pathname]);

  // Close the drawer on Esc.
  React.useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  return (
    <Context.Provider value={{ isOpen, openSidebar, closeSidebar }}>{children}</Context.Provider>
  );
}

// custom hook to consume all context values { isOpen, openSidebar, closeSidebar }
export function useDashboardContext() {
  return React.useContext(Context);
}
