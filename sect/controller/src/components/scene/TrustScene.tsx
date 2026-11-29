'use client';

import { useEffect, useRef } from 'react';
import type { TrustSceneProps } from './types';

type Handle = { update(p: TrustSceneProps): void; resize(): void; dispose(): void };

/** The 3D trust scene. Decorative: the host page supplies the accessible text. */
export default function TrustScene(props: TrustSceneProps) {
  const ref = useRef<HTMLDivElement>(null);
  const handle = useRef<Handle | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    let ro: ResizeObserver | undefined;
    import('./engine').then(({ create }) => {
      if (cancelled) return;
      const h = create(el, { onUnavailable: () => latest.current.onUnavailable?.() });
      handle.current = h;
      h.update(latest.current);
      ro = new ResizeObserver(() => h.resize());
      ro.observe(el);
    });
    return () => {
      cancelled = true;
      ro?.disconnect();
      handle.current?.dispose();
      handle.current = null;
    };
  }, []);

  useEffect(() => {
    handle.current?.update(props);
  });

  return <div ref={ref} aria-hidden="true" className={props.className} style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }} />;
}
