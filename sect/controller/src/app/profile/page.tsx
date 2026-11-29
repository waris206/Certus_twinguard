"use client"
import { useState, useEffect } from 'react';

export default function Profile() {
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const fetchData = async () => {
            try {
                const challenge = new URLSearchParams(window.location.search).get('challenge');
                if (!challenge) {
                    setError('Missing challenge in URL.');
                    return;
                }

                const response = await fetch(`/api/token?challenge=${encodeURIComponent(challenge)}`, {
                    method: 'GET',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include', // send cookies for session
                });

                // If not logged in, token route redirects to signin; fetch follows and returns HTML
                if (!response.ok) {
                    if (response.status === 405) {
                        setError('Method not allowed. Please sign in first and use the link again.');
                    } else {
                        setError(`Request failed (${response.status}). Please sign in first.`);
                    }
                    return;
                }

                const contentType = response.headers.get('content-type');
                if (!contentType || !contentType.includes('application/json')) {
                    setError('Not signed in. Redirecting to sign in...');
                    window.location.href = `/api/auth/signin?callbackUrl=${encodeURIComponent(window.location.href)}`;
                    return;
                }

                const data = await response.json();

                const clientServerResponse = await fetch('http://localhost:8080/callback', {
                    method: 'POST',
                    mode: 'cors',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data),
                });

                const clientServerData = await clientServerResponse.json();
                console.log(clientServerData);
            } catch (err) {
                console.error('Error:', err);
                setError('Failed to get token. Ensure you are signed in and the client app is running on localhost:8080.');
            }
        };

        fetchData();
    }, []);

    return (
        <div className="flex min-h-screen items-center justify-center px-4 py-10">
            <div className="card w-full max-w-[360px] p-6 text-center">
              {error ? (
                <>
                  <svg width="40" height="40" viewBox="0 0 52 52" fill="none" className="mx-auto mb-4 text-warn" aria-hidden="true">
                    <circle cx="26" cy="26" r="22" stroke="currentColor" strokeWidth="2" />
                    <path d="M26 15v14M26 35v2" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                  </svg>
                  <h1 className="mb-2 text-title text-ink">Token could not be loaded</h1>
                  <p role="alert" className="mb-6 text-sm text-ink-2">{error}</p>
                  <a
                    href={`/api/auth/signin?callbackUrl=${encodeURIComponent(typeof window !== 'undefined' ? window.location.href : '/profile')}`}
                    className="btn-primary btn-lg w-full"
                  >
                    Sign In
                  </a>
                </>
              ) : (
                <>
                  <svg width="40" height="40" viewBox="0 0 52 52" fill="none" className="mx-auto mb-4 text-ok" aria-hidden="true">
                    <circle cx="26" cy="26" r="22" stroke="currentColor" strokeWidth="2" />
                    <path d="M16 27l7 7 13-15" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <h1 className="mb-2 text-title text-ink">You&apos;re signed in</h1>
                  <p role="status" className="text-sm text-ink-2">Handing the session to your desktop app…</p>
                </>
              )}
            </div>
        </div>
    );
}
