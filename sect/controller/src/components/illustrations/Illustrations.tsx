import React from 'react';

/*
 * Line-art illustrations for hero bands, empty states and the home tiles.
 * Pure SVG + the CSS animations in globals.css (.ill ...): quiet, slow, and
 * switched off by prefers-reduced-motion (they then rest in a finished pose).
 * Strokes use currentColor (the parent sets it, usually --accent); secondary
 * lines use --ink-2 and the one warm detail uses --ember. Always decorative.
 */

export type IllustrationVariant =
  | 'network' | 'connector' | 'resource' | 'users' | 'groups' | 'policy' | 'device' | 'badge' | 'key';

const DIM = { stroke: 'var(--ink-2)', opacity: 0.45 } as const;

const ART: Record<IllustrationVariant, React.ReactNode> = {
  // An orbiting globe of dots.
  network: (
    <>
      <circle cx="120" cy="90" r="44" />
      <ellipse cx="120" cy="90" rx="18" ry="44" />
      <ellipse cx="120" cy="90" rx="44" ry="14" {...DIM} />
      <path d="M76 90h88M120 46v88" {...DIM} />
      <g className="orbit">
        <g transform="rotate(-24 120 90)">
          <ellipse cx="120" cy="90" rx="78" ry="26" strokeDasharray="2 7" {...DIM} />
          <circle cx="198" cy="90" r="4.5" fill="currentColor" stroke="none" />
          <circle cx="70" cy="110" r="3.5" fill="var(--ember)" stroke="none" />
          <circle cx="93" cy="66" r="3" fill="currentColor" stroke="none" />
        </g>
      </g>
      <g className="orbit-rev">
        <circle cx="120" cy="90" r="62" strokeDasharray="1 9" strokeLinecap="round" {...DIM} />
        <circle cx="182" cy="90" r="3" fill="currentColor" stroke="none" />
        <circle cx="58" cy="90" r="3" fill="currentColor" stroke="none" />
        <circle cx="120" cy="28" r="2.5" fill="var(--ember)" stroke="none" />
      </g>
    </>
  ),

  // A gateway between a network and the console, with packets flowing through it.
  connector: (
    <>
      <rect x="14" y="66" width="46" height="48" rx="11" />
      <path d="M26 82h22M26 92h14M26 102h18" {...DIM} />
      <path d="M60 90H94M146 90H182" {...DIM} />
      <path className="flow" d="M60 90H94" strokeWidth="3.5" stroke="var(--ember)" />
      <path className="flow flow-slow" d="M146 90H182" strokeWidth="3.5" />
      <path d="M120 62l24 14v28l-24 14-24-14V76z" />
      <circle cx="120" cy="90" r="8" />
      <circle className="pulse" cx="120" cy="90" r="30" />
      <rect x="182" y="66" width="46" height="48" rx="11" />
      <circle cx="205" cy="86" r="5" />
      <path d="M194 102h22" {...DIM} />
    </>
  ),

  // A house with a lock that pulses.
  resource: (
    <>
      <path d="M44 98L120 36l76 62" />
      <path d="M62 86v62h116V86" />
      <path d="M156 56V40h14v28" {...DIM} />
      <path d="M30 148h180" {...DIM} />
      <rect x="102" y="106" width="36" height="28" rx="6" />
      <path d="M109 106v-9a11 11 0 0 1 22 0v9" />
      <circle cx="120" cy="119" r="3" fill="var(--ember)" stroke="none" />
      <circle className="pulse" cx="120" cy="120" r="32" />
      <circle className="pulse pulse-2" cx="120" cy="120" r="32" />
    </>
  ),

  // Three people.
  users: (
    <>
      <g className="float float-2">
        <circle cx="58" cy="82" r="11" />
        <path d="M36 138c1-18 10-28 22-28s21 10 22 28" />
      </g>
      <g className="float float-3">
        <circle cx="182" cy="82" r="11" />
        <path d="M160 138c1-18 10-28 22-28s21 10 22 28" />
      </g>
      <g className="float">
        <circle cx="120" cy="66" r="17" />
        <path d="M88 142c2-26 16-38 32-38s30 12 32 38" />
      </g>
      <circle className="blink" cx="136" cy="52" r="4" fill="var(--ember)" stroke="none" />
      <circle className="blink blink-2" cx="198" cy="66" r="3" fill="currentColor" stroke="none" />
      <path d="M28 148h184" {...DIM} />
    </>
  ),

  // A hub with three clusters.
  groups: (
    <>
      <circle cx="120" cy="92" r="16" />
      <circle cx="120" cy="92" r="5" fill="currentColor" stroke="none" />
      <path d="M106 82L72 58M134 82l36-20M120 108v22" {...DIM} />
      <path className="flow-slow" d="M106 82L72 58M134 82l36-20M120 108v22" strokeWidth="3.5" />
      <g className="float float-2">
        <circle cx="58" cy="48" r="22" strokeDasharray="3 5" />
        <circle cx="58" cy="44" r="6" />
        <path d="M46 62c2-7 6-10 12-10s10 3 12 10" />
      </g>
      <g className="float">
        <circle cx="184" cy="54" r="22" strokeDasharray="3 5" />
        <circle cx="184" cy="50" r="6" />
        <path d="M172 68c2-7 6-10 12-10s10 3 12 10" />
      </g>
      <g className="float float-3">
        <circle cx="120" cy="146" r="22" strokeDasharray="3 5" />
        <circle cx="120" cy="142" r="6" />
        <path d="M108 160c2-7 6-10 12-10s10 3 12 10" />
      </g>
      <circle className="blink" cx="150" cy="30" r="3" fill="var(--ember)" stroke="none" />
    </>
  ),

  // A shield that draws itself.
  policy: (
    <>
      <path pathLength="1" className="draw" d="M120 26l58 20v50c0 34-25 54-58 66-33-12-58-32-58-66V46z" />
      <path pathLength="1" className="draw draw-late" d="M92 96l20 20 38-42" stroke="var(--ember)" strokeWidth="3" />
      <path d="M120 44l40 14v38c0 24-17 40-40 49-23-9-40-25-40-49V58z" {...DIM} strokeDasharray="2 7" />
      <circle className="blink" cx="196" cy="40" r="3" fill="currentColor" stroke="none" />
      <circle className="blink blink-2" cx="44" cy="120" r="3" fill="var(--ember)" stroke="none" />
    </>
  ),

  // A laptop and a phone, with signal arcs.
  device: (
    <>
      <rect x="28" y="70" width="112" height="70" rx="9" />
      <rect x="14" y="140" width="140" height="9" rx="4.5" />
      <path d="M72 148h12" {...DIM} />
      <rect x="168" y="86" width="40" height="66" rx="10" />
      <path d="M180 94h16" {...DIM} />
      <circle cx="188" cy="142" r="2.5" fill="currentColor" stroke="none" />
      <circle cx="84" cy="105" r="9" />
      <path d="M80 105l3 3 6-6" stroke="var(--ember)" />
      <g strokeLinecap="round">
        <path className="blink" d="M70 50a20 20 0 0 1 28 0" />
        <path className="blink blink-2" d="M60 40a34 34 0 0 1 48 0" />
        <circle cx="84" cy="58" r="2.5" fill="currentColor" stroke="none" />
      </g>
      <path className="flow-slow" d="M140 112h28" strokeWidth="3.5" stroke="var(--ember)" />
    </>
  ),

  // An ID badge (managers).
  badge: (
    <>
      <g className="float">
        <rect x="52" y="48" width="136" height="92" rx="14" />
        <circle cx="90" cy="86" r="14" />
        <path d="M70 124c2-12 10-18 20-18s18 6 20 18" />
        <path d="M126 76h42M126 92h30M126 108h36" {...DIM} />
        <path d="M120 30v18" {...DIM} />
        <circle cx="120" cy="28" r="4" fill="var(--ember)" stroke="none" />
      </g>
      <circle className="pulse" cx="170" cy="62" r="10" />
    </>
  ),

  // A key (admins).
  key: (
    <>
      <g className="float">
        <circle cx="82" cy="90" r="30" />
        <circle cx="82" cy="90" r="11" />
        <path d="M112 90h92M178 90v18M194 90v13" />
      </g>
      <circle className="pulse" cx="82" cy="90" r="30" />
      <circle className="blink" cx="204" cy="62" r="3" fill="var(--ember)" stroke="none" />
    </>
  ),
};

type Props = {
  variant: IllustrationVariant;
  className?: string;
  /** lg: hero band and empty state. sm: tiles, where the drawing is scaled down. */
  weight?: 'lg' | 'sm';
};

export default function Illustration({ variant, className = '', weight = 'lg' }: Props) {
  return (
    <svg
      viewBox="0 0 240 180"
      fill="none"
      stroke="currentColor"
      strokeWidth={weight === 'lg' ? 1.75 : 3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`ill ${className}`}
    >
      {ART[variant]}
    </svg>
  );
}
