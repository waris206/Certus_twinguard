// Self-hosted variable fonts: nothing is fetched from Google at build or run time.
import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './globals.css';
import React from 'react';
import Script from 'next/script';
import type { Metadata, Viewport } from 'next';
import { DashboardLayout } from '@/dashboard/Layout';
import AuthProvider from '@/app/context/AuthProvider';
import { headers } from "next/headers";
import Atmosphere from '@/components/Atmosphere';
import EmberCursor from '@/components/cursor/EmberCursor';

export const metadata: Metadata = {
  title: 'Certus',
};

// Emits <meta name="color-scheme"> so native controls follow the theme.
export const viewport: Viewport = {
  colorScheme: 'dark light',
  themeColor: '#06100E',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {

  const headersList = headers();
  const path = headersList.get('x-pathname');
  // Pages without the dashboard chrome: auth screens, denied, profile, and any
  // route the middleware didn't tag (login/signup are excluded from middleware).
  const bare = path === '/denied' || path === '/profile' || path === '/login' || path === '/signup' || path === null;

  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        {/* Apply the stored appearance before first paint so there is no flash. Must be a
            src script (the app router does not run inline beforeInteractive), and it sits
            inside <body>: a <script> directly under <html> is moved by the HTML parser, which
            breaks hydration. */}
        <Script src="/theme-init.js" strategy="beforeInteractive" />
        <a href="#main" className="skip-link">Skip to content</a>
        <Atmosphere />
        <EmberCursor />
        <AuthProvider>
          {!bare ? (
            <DashboardLayout>
              {children}
            </DashboardLayout>
          ) : (
            <main id="main" tabIndex={-1} className="min-h-screen">
              {children}
            </main>
          )}
        </AuthProvider>
      </body>
    </html>
  );
}
