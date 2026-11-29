// The "Cursor Effects" preference: localStorage key `sect-cursor`, on by default.
const KEY = 'sect-cursor';
export const CURSOR_EVENT = 'sect-cursor-change';

export function readCursorPref(): boolean {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
}

export function writeCursorPref(on: boolean) {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode: applies for this visit only */ }
  window.dispatchEvent(new CustomEvent(CURSOR_EVENT, { detail: on }));
}

/** Effects run only for a fine pointer, no reduced-motion request, and the user's own switch. */
export function effectsAllowed(): boolean {
  return readCursorPref()
    && window.matchMedia('(pointer: fine)').matches
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
