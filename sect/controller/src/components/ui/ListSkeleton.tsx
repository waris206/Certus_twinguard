import React from 'react';

/** Placeholder rows while a list loads. */
export default function ListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2 p-4" aria-busy="true">
      <span className="sr-only">Loading</span>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-10 animate-pulse rounded-lg bg-fill" />
      ))}
    </div>
  );
}
