'use client';
import { useState } from 'react';
import Link from 'next/link';
import AuthShell from '@/components/auth/AuthShell';
import { CheckCircleIcon } from '@/components/icons/Icons';

export default function SignupPage() {
  const [form, setForm] = useState({ name: '', email: '', reason: '' });
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setForm((p) => ({ ...p, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (res.ok) setSubmitted(true);
      else setError(data.error || 'The request could not be sent. Check the details and try again.');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell>
        <div className="card p-6 sm:p-8">
          {submitted ? (
            <div className="space-y-4 text-center">
              <CheckCircleIcon size={32} className="mx-auto text-ok" />
              <div>
                <h1 className="text-title text-ink">Request Sent</h1>
                <p className="mt-1 text-sm text-ink-2">
                  If your email is eligible, an administrator will approve it and you can sign in.
                </p>
              </div>
              <Link href="/login" className="btn-secondary btn-lg w-full">Back to Sign In</Link>
            </div>
          ) : (
            <>
              <h1 className="text-large-title text-ink">Request Access</h1>
              <p className="mb-6 mt-1 text-sm text-ink-2">An administrator will review your request.</p>

              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <label htmlFor="name" className="label">Full name</label>
                  <input id="name" name="name" type="text" autoComplete="name" value={form.name} onChange={handleChange} className="field" placeholder="Jane Doe" />
                </div>
                <div>
                  <label htmlFor="email" className="label">Work email</label>
                  <input id="email" name="email" type="email" autoComplete="email" required value={form.email} onChange={handleChange} className="field" placeholder="jane@company.com" aria-invalid={!!error} aria-describedby={error ? 'signup-error' : undefined} />
                </div>
                <div>
                  <label htmlFor="reason" className="label">Reason for access</label>
                  <textarea id="reason" name="reason" rows={3} value={form.reason} onChange={handleChange} className="field resize-none" placeholder="Which team, and what you need to manage" />
                </div>

                {error && (
                  <p id="signup-error" role="alert" className="text-sm text-danger">{error}</p>
                )}

                <button type="submit" disabled={loading} className="btn-primary btn-lg w-full">
                  {loading ? 'Sending…' : 'Request Access'}
                </button>
              </form>
            </>
          )}
        </div>

        {!submitted && (
          <p className="mt-5 text-center text-sm text-ink-2 min-[900px]:text-left">
            Already have access?{' '}
            <Link href="/login" className="font-medium text-accent hover:underline">Sign in</Link>
          </p>
        )}
    </AuthShell>
  );
}
