'use client'
import React, { useEffect, useId, useRef } from 'react';
import { CloseIcon } from '@/components/icons/Icons';

type ModalProps = {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: string; // Tailwind max-w-* class, defaults to max-w-lg (applies from 640px up; below that it is a full-width sheet)
  role?: 'dialog' | 'alertdialog';
  describedBy?: string;
};

// Tailwind only sees whole class names, so the sm: variants are spelled out here.
const WIDTH: Record<string, string> = {
  'max-w-sm': 'sm:max-w-sm',
  'max-w-md': 'sm:max-w-md',
  'max-w-lg': 'sm:max-w-lg',
  'max-w-xl': 'sm:max-w-xl',
  'max-w-2xl': 'sm:max-w-2xl',
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// A confirm dialog sits on top of its form modal: only the top-most one answers Esc and Tab.
const stack: object[] = [];

/**
 * Shared dialog shell (a centred modal from 640px up, a bottom sheet below).
 * Form modals keep their own <form> bodies and state; give the form an id and
 * point the footer's submit button at it with the `form` attribute.
 * Focus moves in on open, Tab stays inside, Esc closes, and focus returns to
 * whatever opened it.
 */
export default function Modal({ title, onClose, children, footer, maxWidth = 'max-w-lg', role = 'dialog', describedBy }: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Captured during render: an autoFocus field takes focus in the same commit, before effects run.
  const nestedRef = useRef<boolean | null>(null);
  if (nestedRef.current === null) nestedRef.current = stack.length > 0;
  const openerRef = useRef<HTMLElement | null>(null);
  if (openerRef.current === null && typeof document !== 'undefined') {
    openerRef.current = document.activeElement as HTMLElement | null;
  }

  useEffect(() => {
    const token = {};
    stack.push(token);
    const opener = openerRef.current;
    const panel = panelRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // An autoFocus field or button may already hold focus; otherwise take the first field.
    if (panel && !panel.contains(document.activeElement)) {
      const first = panel.querySelector<HTMLElement>('input, select, textarea')
        ?? panel.querySelector<HTMLElement>(FOCUSABLE)
        ?? panel;
      first.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('keydown', onKey);
      stack.splice(stack.indexOf(token), 1);
      document.body.style.overflow = previousOverflow;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return (
    <div
      className={`modal-backdrop${nestedRef.current ? ' is-nested' : ''}`}
      onMouseDown={(e) => {
        // Only close when the backdrop itself is clicked, not the panel.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`modal-panel ${WIDTH[maxWidth] ?? maxWidth} focus:outline-none`}
      >
        <div className="flex shrink-0 items-center justify-between gap-4 px-6 pb-2 pt-5">
          <h2 id={titleId} className="text-title text-ink">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="btn-icon -mr-2">
            <CloseIcon />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-2">{children}</div>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-4 pb-[max(16px,env(safe-area-inset-bottom))]">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
