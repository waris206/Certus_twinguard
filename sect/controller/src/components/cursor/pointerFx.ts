// Delegated pointer effects: card spotlight, magnetic primary buttons and tile tilt.
// One pointermove listener; the DOM is read and written once per frame.

const MAG_PX = 3;
const TILT_DEG = 4;

export function attachPointerFx(): () => void {
  let ev: PointerEvent | null = null;
  let raf = 0;
  let mag: HTMLElement | null = null;
  let tilt: HTMLElement | null = null;

  const resetMag = () => {
    mag?.style.removeProperty('--mag-x');
    mag?.style.removeProperty('--mag-y');
    mag = null;
  };
  const resetTilt = () => {
    tilt?.style.removeProperty('--rx');
    tilt?.style.removeProperty('--ry');
    tilt = null;
  };

  const frame = () => {
    raf = 0;
    if (!ev) return;
    const { clientX: x, clientY: y } = ev;
    const t = ev.target instanceof Element ? ev.target : null;

    const c = t?.closest<HTMLElement>('.card') ?? null;
    if (c) {
      const r = c.getBoundingClientRect();
      c.style.setProperty('--mx', `${x - r.left}px`);
      c.style.setProperty('--my', `${y - r.top}px`);
    }

    // Magnetic: only while the pointer is inside the button, so the hit area never moves away from it.
    const b = t?.closest<HTMLElement>('.btn-primary:not(:disabled)') ?? null;
    if (mag && mag !== b) resetMag();
    if (b) {
      const r = b.getBoundingClientRect();
      const nx = Math.max(-1, Math.min(1, (x - (r.left + r.width / 2)) / (r.width / 2)));
      const ny = Math.max(-1, Math.min(1, (y - (r.top + r.height / 2)) / (r.height / 2)));
      b.style.setProperty('--mag-x', `${(nx * MAG_PX).toFixed(2)}px`);
      b.style.setProperty('--mag-y', `${(ny * MAG_PX).toFixed(2)}px`);
      mag = b;
    }

    // Tilt: only elements that opt in with data-tilt (tiles, never tables or forms).
    const tl = t?.closest<HTMLElement>('[data-tilt]') ?? null;
    if (tilt && tilt !== tl) resetTilt();
    if (tl) {
      const r = tl.getBoundingClientRect();
      const nx = (x - (r.left + r.width / 2)) / (r.width / 2);
      const ny = (y - (r.top + r.height / 2)) / (r.height / 2);
      tl.style.setProperty('--ry', `${(Math.max(-1, Math.min(1, nx)) * TILT_DEG).toFixed(2)}deg`);
      tl.style.setProperty('--rx', `${(-Math.max(-1, Math.min(1, ny)) * TILT_DEG).toFixed(2)}deg`);
      tilt = tl;
    }
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    ev = e;
    if (!raf) raf = requestAnimationFrame(frame);
  };
  const onLeave = () => { ev = null; resetMag(); resetTilt(); };

  window.addEventListener('pointermove', onMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onLeave);
  return () => {
    window.removeEventListener('pointermove', onMove);
    document.documentElement.removeEventListener('pointerleave', onLeave);
    if (raf) cancelAnimationFrame(raf);
    resetMag();
    resetTilt();
  };
}
