'use client'
import React from 'react';
import dynamic from 'next/dynamic';
import CertusLogo from '@/components/CertusLogo';
import useMediaQuery from '@/components/ui/useMediaQuery';

// Loaded after the form is on screen; the page never waits for it.
const TrustScene = dynamic(() => import('@/components/scene/TrustScene'), { ssr: false, loading: () => null });

// Plain statements about the product, not figures.
const CAPABILITIES = ['No open ports at home', 'End-to-end encrypted', 'Trust checked continuously'];

/**
 * Split frame for sign-in, request access and access denied. Left (58% from 900px up): a night panel with
 * the ambient 3D scene. Right: the form on glass. Below 900px the scene is dropped for a compact gradient header.
 */
export default function AuthShell({ children }: { children: React.ReactNode }) {
  const wide = useMediaQuery('(min-width: 900px)');
  const [sceneOk, setSceneOk] = React.useState(true);

  return (
    <div className="min-h-screen min-[900px]:flex">
      <aside className="night auth-hero px-6 py-8 min-[900px]:sticky min-[900px]:top-0 min-[900px]:flex min-[900px]:h-screen min-[900px]:w-[58%] min-[900px]:shrink-0 min-[900px]:flex-col min-[900px]:justify-end min-[900px]:px-14 min-[900px]:pb-14">
        <div className="hero-band-grid" aria-hidden="true" />
        {wide && sceneOk && (
          <div className="absolute inset-0" aria-hidden="true">
            <TrustScene mode="ambient" onUnavailable={() => setSceneOk(false)} className="h-full w-full" />
          </div>
        )}
        <div className="hero-fade-bottom" aria-hidden="true" />
        <div className="pointer-events-none relative z-10 max-w-xl">
          <span className="chip chip-live">Zero-trust for the smart home</span>
          <p className="hero-title hero-title-sm mt-4 min-[900px]:mt-6 min-[900px]:[font-size:clamp(44px,5.4vw,76px)]">
            Every request<br />
            <span className="accent-text">earns its way in.</span>
          </p>
          <ul className="mt-5 hidden flex-wrap gap-2 min-[900px]:mt-8 min-[900px]:flex">
            {CAPABILITIES.map((c) => (
              <li key={c} className="chip">{c}</li>
            ))}
          </ul>
        </div>
      </aside>

      <div className="flex flex-1 items-center justify-center px-4 py-10 min-[900px]:px-10">
        <div className="w-full max-w-[400px]">
          <div className="mb-6 flex justify-center min-[900px]:justify-start">
            <CertusLogo width={120} height={42} />
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}
