import type { Config } from 'tailwindcss';

// Colours are semantic tokens defined in src/app/globals.css (dark default, light, and the always-dark .night scope).
const token = (name: string) => `var(--${name})`;

const config: Config = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      fontFamily: {
        // Self-hosted variable fonts (imported in app/layout.tsx); the stacks live in globals.css.
        sans: ['var(--font-sans)'],
        display: ['var(--font-display)'],
        mono: ['var(--font-mono)'],
      },
      // Type scale: body 14/20 is text-sm and caption 12/16 is text-xs (Tailwind defaults).
      fontSize: {
        'large-title': ['clamp(30px, 5vw, 40px)', { lineHeight: '1.1', letterSpacing: '-0.03em', fontWeight: '700' }],
        title: ['19px', { lineHeight: '26px', letterSpacing: '-0.015em', fontWeight: '600' }],
        secondary: ['13px', { lineHeight: '18px' }],
      },
      colors: {
        canvas: token('canvas'),
        card: token('card'),
        ink: token('ink'),
        'ink-2': token('ink-2'),
        line: token('line'),
        'line-strong': token('line-strong'),
        fill: token('fill'),
        'fill-2': token('fill-2'),
        accent: token('accent'),
        'accent-fill': token('accent-fill'),
        'on-accent': token('on-accent'),
        'accent-tint': token('accent-tint'),
        ok: token('ok'),
        danger: token('danger'),
        warn: token('warn'),
        ember: token('ember'),
      },
    },
  },
  plugins: [],
};
export default config;
