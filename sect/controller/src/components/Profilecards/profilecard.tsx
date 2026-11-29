import React from 'react';
import { User as UserType } from "@/types/user";

/** Avatar plus name, email and role. Rendered as a fragment so the parent row controls layout. */
export default function ProfileCard({ user }: { user: UserType }) {
  return (
    <>
      <div className="shrink-0">
        {user.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={user.image} alt="" className="h-9 w-9 rounded-full object-cover" />
        ) : (
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-fill-2 text-sm font-medium text-ink" aria-hidden="true">
            {user.email[0].charAt(0).toUpperCase()}
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2">
          <span className="truncate font-medium text-ink">{user.name || user.email.split('@')[0]}</span>
          <span className="tag shrink-0 capitalize">{user.role}</span>
        </p>
        <p className="truncate text-secondary text-ink-2">{user.email}</p>
      </div>
    </>
  );
}
