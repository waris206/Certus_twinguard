'use client'
import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { AlertIcon, CheckCircleIcon, CloseIcon, InfoIcon } from '@/components/icons/Icons';

type ToastKind = 'success' | 'error' | 'info';
type ToastItem = { id: number; kind: ToastKind; message: string; leaving: boolean };

type ToastApi = {
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
};

const ToastContext = createContext<ToastApi | null>(null);

/** Action feedback for the whole console: `const toast = useToast()`. */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}

// Status is an icon plus the message text, never colour alone.
const ICON: Record<ToastKind, React.ReactNode> = {
  success: <CheckCircleIcon className="text-ok" />,
  error: <AlertIcon className="text-danger" />,
  info: <InfoIcon className="text-ink-2" />,
};

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    // Play the exit animation, then drop from state.
    setToasts((t) => t.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 160);
  }, []);

  const push = useCallback((kind: ToastKind, message: string) => {
    const id = nextId.current++;
    setToasts((t) => [...t.slice(-3), { id, kind, message, leaving: false }]);
    setTimeout(() => dismiss(id), 4000);
  }, [dismiss]);

  const api = useMemo<ToastApi>(() => ({
    success: (m) => push('success', m),
    error: (m) => push('error', m),
    info: (m) => push('info', m),
  }), [push]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[70] mx-auto flex max-w-sm flex-col gap-2 sm:inset-x-auto sm:right-5 sm:mx-0 sm:w-80">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast pointer-events-auto flex items-center gap-3 px-4 py-3 ${t.leaving ? 'toast-out' : 'toast-in'}`}
            role="status"
          >
            <span className="shrink-0">{ICON[t.kind]}</span>
            <p className="min-w-0 flex-1 text-sm text-ink">{t.message}</p>
            <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss" className="btn-icon -mr-2">
              <CloseIcon size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
