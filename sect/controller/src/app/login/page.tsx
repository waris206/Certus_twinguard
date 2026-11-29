'use client';
import { useState } from 'react';
import { signIn } from 'next-auth/react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import AuthShell from '@/components/auth/AuthShell';

/**
 * Where to go after sign-in: a path on this site only. Parsed the way the browser will read it,
 * so "/\t/evil.com" (browsers drop tabs and newlines) or "/\evil.com" cannot leave the site.
 */
function sameOriginPath(raw: string): string {
  if (typeof window === 'undefined') return '/';
  try {
    const url = new URL(raw, window.location.origin);
    // The full URL, not just its path: "/.//evil.com" has the path "//evil.com", which a browser
    // would read as another site.
    return url.origin === window.location.origin ? url.href : '/';
  } catch {
    return '/';
  }
}

export default function LoginPage() {
  const params = useSearchParams();
  const rawCallbackUrl = params.get('callbackUrl') || '/';
  const callbackUrl = sameOriginPath(rawCallbackUrl);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    const res = await signIn('credentials', { email, password, redirect: false });
    setLoading(false);
    if (res?.error) {
      setError('The email or password is incorrect. Check both and try again, or request access.');
    } else {
      // Full navigation: the root layout treats /login as chrome-free, and a client push would keep that layout.
      window.location.assign(callbackUrl);
    }
  };

  return (
    <AuthShell>
        <div className="card p-6 sm:p-8">
          <h1 className="text-large-title text-ink">Sign In</h1>
          <p className="mb-6 mt-1 text-sm text-ink-2">Sign in to the Certus console.</p>

          <form onSubmit={handleCredentials} className="space-y-4">
            <div>
              <label htmlFor="email" className="label">Email</label>
              <input
                id="email" type="email" required autoComplete="username"
                value={email} onChange={(e) => setEmail(e.target.value)}
                className="field" placeholder="you@example.com"
                aria-invalid={!!error} aria-describedby={error ? 'login-error' : undefined}
              />
            </div>
            <div>
              <label htmlFor="password" className="label">Password</label>
              <input
                id="password" type="password" required autoComplete="current-password"
                value={password} onChange={(e) => setPassword(e.target.value)}
                className="field" placeholder="Password"
                aria-invalid={!!error} aria-describedby={error ? 'login-error' : undefined}
              />
            </div>

            {error && (
              <p id="login-error" role="alert" className="text-sm text-danger">{error}</p>
            )}

            <button type="submit" disabled={loading} className="btn-primary btn-lg w-full">
              {loading ? 'Signing In…' : 'Sign In'}
            </button>
          </form>

          <div className="my-5 flex items-center gap-3 text-secondary text-ink-2">
            <div className="h-px flex-1 bg-line" /> or <div className="h-px flex-1 bg-line" />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <button type="button" onClick={() => signIn('github', { callbackUrl })} className="btn-secondary">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5A11.5 11.5 0 0 0 .5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.34-1.3-1.7-1.3-1.7-1.06-.72.08-.71.08-.71 1.17.08 1.79 1.2 1.79 1.2 1.04 1.79 2.73 1.27 3.4.97.1-.76.41-1.27.74-1.56-2.56-.29-5.26-1.28-5.26-5.7 0-1.26.45-2.29 1.2-3.1-.12-.29-.52-1.46.11-3.05 0 0 .98-.31 3.2 1.18a11.1 11.1 0 0 1 5.83 0c2.22-1.5 3.2-1.18 3.2-1.18.63 1.59.23 2.76.11 3.05.75.81 1.2 1.84 1.2 3.1 0 4.43-2.7 5.4-5.28 5.69.42.36.8 1.08.8 2.18v3.23c0 .31.2.67.8.56A11.5 11.5 0 0 0 23.5 12 11.5 11.5 0 0 0 12 .5Z"/></svg>
              GitHub
            </button>
            <button type="button" onClick={() => signIn('google', { callbackUrl })} className="btn-secondary">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 10.2v3.9h5.5c-.24 1.4-1.7 4.1-5.5 4.1a6.2 6.2 0 0 1 0-12.4c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.6 2.9 14.5 2 12 2A10 10 0 1 0 22 12c0-.7-.07-1.2-.16-1.8H12Z"/></svg>
              Google
            </button>
          </div>
        </div>

        <p className="mt-5 text-center text-sm text-ink-2 min-[900px]:text-left">
          Need access?{' '}
          <Link href="/signup" className="font-medium text-accent hover:underline">Request access</Link>
        </p>
    </AuthShell>
  );
}
