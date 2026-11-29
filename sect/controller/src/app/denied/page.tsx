"use client";
import { signOut } from 'next-auth/react';
import AuthShell from '@/components/auth/AuthShell';

export default function Denied() {
  return (
    <AuthShell>
        <div className="card p-6 sm:p-8">
          <h1 className="text-large-title text-ink">Access Denied</h1>
          <p className="mt-2 text-sm text-ink">
            Only Managers and Admins can open the admin console, and your account has a different role.
          </p>
          <p className="mt-2 text-sm text-ink-2">
            If you think this is a mistake, ask an administrator to change your role, then sign in again.
          </p>
          <button
            type="button"
            className="btn-primary btn-lg mt-6 w-full"
            onClick={() => signOut({ callbackUrl: '/' })}
          >
            Sign Out
          </button>
        </div>
    </AuthShell>
  );
}
