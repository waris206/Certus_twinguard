'use client'
import { useEffect, useRef, useState } from 'react';
import { CURSOR_EVENT, effectsAllowed } from './pref';
import { attachPointerFx } from './pointerFx';

/*
 * The ember cursor. The native pointer is never hidden or replaced: this is one
 * pointer-events:none canvas that draws a small warm glow and a thin ring near
 * the pointer. It fades out over text fields and while selecting text, sheds a
 * few sparks only on fast moves, and bursts on click. One rAF loop that sleeps
 * when nothing moves. Off for touch and for reduced motion, and the user can
 * switch it off in the account menu (localStorage `sect-cursor`).
 */

const INTERACTIVE = 'a[href], button:not(:disabled), [role="button"], [role="link"], [role="tab"], [role="radio"], [role="switch"], input, select, textarea, [data-cursor]';
const NON_TEXT_INPUT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image']);
const MAX_PARTICLES = 40;
const SPARK_LIFE = 400;
const BURST_LIFE = 420;
const FAST = 1.3; // px per ms

type Rgb = [number, number, number];
type Particle = { x: number; y: number; vx: number; vy: number; born: number; life: number; size: number };
type Burst = { x: number; y: number; born: number };

function parseColor(v: string, fallback: Rgb): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function isTextField(t: Element | null): boolean {
  const el = t?.closest<HTMLElement>('input, textarea, [contenteditable]');
  if (!el) return false;
  if (el instanceof HTMLInputElement) return !NON_TEXT_INPUT.has(el.type);
  return el.getAttribute('contenteditable') !== 'false';
}

function run(canvas: HTMLCanvasElement): () => void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const g = ctx;

  let dirty: { x0: number; y0: number; x1: number; y1: number } | null = null;
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    dirty = null;
  };

  // Pointer target, glow (eases fast), ring (eases slower).
  let px = -100, py = -100, gx = -100, gy = -100, rx = -100, ry = -100;
  let ringR = 12, hot = 0, alpha = 0, alphaTarget = 0;
  let seen = false, inside = true, overText = false, selecting = false, down = false, overInteractive = false;
  let lastT = 0, lastX = 0, lastY = 0, lastSpark = 0;

  const particles: Particle[] = [];
  const bursts: Burst[] = [];

  let ember: Rgb = [255, 154, 82];
  let mint: Rgb = [47, 214, 163];
  let colorsAt = -Infinity;
  const readColors = (now: number) => {
    if (now - colorsAt < 1500) return;
    colorsAt = now;
    const cs = getComputedStyle(document.documentElement);
    ember = parseColor(cs.getPropertyValue('--ember'), ember);
    mint = parseColor(cs.getPropertyValue('--accent'), mint);
  };

  let raf = 0;
  let running = false;
  let last = 0;

  const recompute = () => {
    alphaTarget = seen && inside && !overText && !selecting ? 1 : 0;
  };

  const rgba = (c: Rgb, a: number) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a.toFixed(3)})`;

  function frame(now: number) {
    const dt = Math.min(now - last, 50);
    last = now;
    readColors(now);
    const k = (tc: number) => 1 - Math.exp(-dt / tc);

    const hotTarget = overInteractive && !overText ? 1 : 0;
    const ringTarget = hotTarget ? 19 : 12;
    gx += (px - gx) * k(60);
    gy += (py - gy) * k(60);
    rx += (px - rx) * k(110);
    ry += (py - ry) * k(110);
    ringR += (ringTarget - ringR) * k(90);
    hot += (hotTarget - hot) * k(100);
    alpha += (alphaTarget - alpha) * k(100);

    if (dirty) g.clearRect(dirty.x0, dirty.y0, dirty.x1 - dirty.x0, dirty.y1 - dirty.y0);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const touch = (x: number, y: number, r: number) => {
      if (x - r < x0) x0 = x - r;
      if (y - r < y0) y0 = y - r;
      if (x + r > x1) x1 = x + r;
      if (y + r > y1) y1 = y + r;
    };

    if (alpha > 0.01) {
      // Glow: small, warm, low opacity.
      const gr = 14;
      const grad = g.createRadialGradient(gx, gy, 0, gx, gy, gr);
      grad.addColorStop(0, rgba(ember, 0.3 * alpha * (1 - hot * 0.4)));
      grad.addColorStop(1, rgba(ember, 0));
      g.fillStyle = grad;
      g.beginPath();
      g.arc(gx, gy, gr, 0, Math.PI * 2);
      g.fill();
      touch(gx, gy, gr);

      // Ring: ember at rest, mint over something clickable.
      const rc: Rgb = [
        ember[0] + (mint[0] - ember[0]) * hot,
        ember[1] + (mint[1] - ember[1]) * hot,
        ember[2] + (mint[2] - ember[2]) * hot,
      ];
      g.beginPath();
      g.arc(rx, ry, ringR, 0, Math.PI * 2);
      if (hot > 0.02) {
        g.fillStyle = rgba(rc, 0.07 * hot * alpha);
        g.fill();
      }
      g.lineWidth = 1.25;
      g.strokeStyle = rgba(rc, (0.5 + 0.3 * hot) * alpha);
      g.stroke();
      touch(rx, ry, ringR + 2);
    }

    // Sparks and burst sparks.
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      const age = now - p.born;
      if (age >= p.life) { particles.splice(i, 1); continue; }
      const f = Math.exp(-dt / 220);
      p.vx *= f; p.vy *= f;
      p.x += p.vx * dt; p.y += p.vy * dt;
      const t = age / p.life;
      g.fillStyle = rgba(ember, (1 - t) * 0.9);
      g.beginPath();
      g.arc(p.x, p.y, p.size * (1 - t * 0.5), 0, Math.PI * 2);
      g.fill();
      touch(p.x, p.y, p.size + 1);
    }

    // Click rings.
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i];
      const t = (now - b.born) / BURST_LIFE;
      if (t >= 1) { bursts.splice(i, 1); continue; }
      const e = 1 - Math.pow(1 - t, 3);
      const r = 6 + 20 * e;
      g.lineWidth = 1.5 - t;
      g.strokeStyle = rgba(ember, (1 - t) * 0.7);
      g.beginPath();
      g.arc(b.x, b.y, r, 0, Math.PI * 2);
      g.stroke();
      touch(b.x, b.y, r + 2);
    }

    dirty = x1 > x0 ? { x0: Math.floor(x0) - 2, y0: Math.floor(y0) - 2, x1: Math.ceil(x1) + 2, y1: Math.ceil(y1) + 2 } : null;

    const settled =
      Math.abs(px - gx) < 0.2 && Math.abs(py - gy) < 0.2 &&
      Math.abs(px - rx) < 0.2 && Math.abs(py - ry) < 0.2 &&
      Math.abs(ringTarget - ringR) < 0.1 &&
      Math.abs(hotTarget - hot) < 0.01 &&
      Math.abs(alphaTarget - alpha) < 0.01;
    if (!settled || particles.length || bursts.length) {
      raf = requestAnimationFrame(frame);
    } else {
      running = false; // sleep: the last frame stays on screen until something moves
    }
  }

  const wake = () => {
    if (running) return;
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  };

  const spawn = (x: number, y: number, vx: number, vy: number, life: number, size: number, now: number) => {
    if (particles.length >= MAX_PARTICLES) particles.shift();
    particles.push({ x, y, vx, vy, born: now, life, size });
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const now = performance.now();
    px = e.clientX; py = e.clientY;
    if (!seen) { gx = rx = px; gy = ry = py; seen = true; }
    inside = true;
    const t = e.target instanceof Element ? e.target : null;
    overText = isTextField(t);
    overInteractive = !!t?.closest(INTERACTIVE);
    recompute();

    // Sparks only on fast moves, a couple at a time, behind the pointer.
    const dt = e.timeStamp - lastT;
    if (lastT && dt > 0 && alpha > 0.3 && !overText && !selecting) {
      const dx = px - lastX, dy = py - lastY;
      const v = Math.hypot(dx, dy) / dt;
      if (v > FAST && now - lastSpark > 26) {
        lastSpark = now;
        const n = v > 3 ? 2 : 1;
        for (let i = 0; i < n; i++) {
          spawn(
            px - dx * 0.2 + (Math.random() - 0.5) * 6,
            py - dy * 0.2 + (Math.random() - 0.5) * 6,
            (-dx / dt) * 0.05 + (Math.random() - 0.5) * 0.05,
            (-dy / dt) * 0.05 + (Math.random() - 0.5) * 0.05 + 0.02,
            SPARK_LIFE, 0.8 + Math.random(), now,
          );
        }
      }
    }
    lastT = e.timeStamp; lastX = px; lastY = py;
    wake();
  };

  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    down = true;
    if (e.button !== 0) return;
    const t = e.target instanceof Element ? e.target : null;
    if (isTextField(t)) return;
    const now = performance.now();
    readColors(now);
    const n = 7;
    const a0 = Math.random() * Math.PI;
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * Math.PI * 2;
      const sp = 0.08 + Math.random() * 0.1;
      spawn(e.clientX, e.clientY, Math.cos(a) * sp, Math.sin(a) * sp, BURST_LIFE, 1 + Math.random() * 1.1, now);
    }
    bursts.push({ x: e.clientX, y: e.clientY, born: now });
    if (bursts.length > 3) bursts.shift();
    wake();
  };

  const onUp = () => {
    down = false;
    selecting = false;
    recompute();
    wake();
  };

  const onSelection = () => {
    if (!down) return;
    const sel = document.getSelection();
    const now = !!sel && !sel.isCollapsed;
    if (now !== selecting) { selecting = now; recompute(); wake(); }
  };

  const onLeave = () => { inside = false; recompute(); wake(); };
  const onEnter = () => { inside = true; recompute(); };
  const onBlur = () => { inside = false; down = false; selecting = false; recompute(); wake(); };

  resize();
  window.addEventListener('resize', resize);
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', onDown, { passive: true, capture: true });
  window.addEventListener('pointerup', onUp, { passive: true, capture: true });
  window.addEventListener('pointercancel', onUp, { passive: true, capture: true });
  window.addEventListener('blur', onBlur);
  document.addEventListener('selectionchange', onSelection);
  document.documentElement.addEventListener('pointerleave', onLeave);
  document.documentElement.addEventListener('pointerenter', onEnter);

  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', resize);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerdown', onDown, { capture: true });
    window.removeEventListener('pointerup', onUp, { capture: true });
    window.removeEventListener('pointercancel', onUp, { capture: true });
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('selectionchange', onSelection);
    document.documentElement.removeEventListener('pointerleave', onLeave);
    document.documentElement.removeEventListener('pointerenter', onEnter);
    g.clearRect(0, 0, window.innerWidth, window.innerHeight);
  };
}

export default function EmberCursor() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [active, setActive] = useState(false);

  // Whether the effects should run: the user's switch, a fine pointer, no reduced-motion request.
  useEffect(() => {
    const update = () => {
      const on = effectsAllowed();
      setActive(on);
      document.documentElement.dataset.fx = on ? 'on' : 'off';
    };
    update();
    window.addEventListener(CURSOR_EVENT, update);
    const queries = [window.matchMedia('(pointer: fine)'), window.matchMedia('(prefers-reduced-motion: reduce)')];
    queries.forEach((q) => q.addEventListener('change', update));
    return () => {
      window.removeEventListener(CURSOR_EVENT, update);
      queries.forEach((q) => q.removeEventListener('change', update));
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const stopFx = attachPointerFx();
    const stopCanvas = ref.current ? run(ref.current) : () => {};
    return () => { stopFx(); stopCanvas(); };
  }, [active]);

  if (!active) return null;
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[9999] h-screen w-screen"
    />
  );
}
