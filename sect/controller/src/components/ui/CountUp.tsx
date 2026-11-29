'use client'
import { useEffect, useRef, useState } from 'react';

type CountUpProps = {
  value: number;
  duration?: number; // ms
  className?: string;
};

/**
 * Animates from the previously displayed value (0 on first show) to the new
 * one with an ease-out cubic. Renders instantly under prefers-reduced-motion.
 * Only ever shows real numbers: the caller passes the value from its API.
 */
export default function CountUp({ value, duration = 900, className }: CountUpProps) {
  const [display, setDisplay] = useState(0);
  const fromRef = useRef(0);

  useEffect(() => {
    const from = fromRef.current;
    if (from === value) {
      setDisplay(value);
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      fromRef.current = value;
      setDisplay(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      const next = Math.round(from + (value - from) * eased);
      fromRef.current = next;
      setDisplay(next);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);

  return <span className={className}>{display}</span>;
}
