'use client'
import { useCallback, useEffect, useState } from 'react';
import useLiveUpdates from './useLiveUpdates';

export type ActivityItem = {
  _id?: string;
  level?: 'info' | 'warn' | 'error' | string;
  actor?: string;
  action?: string;
  message?: string;
  createdAt?: string;
};

const noop = () => {};

/**
 * Live audit-log feed for the console: seeds from /api/logs so the feed
 * isn't empty on load, then prepends entries pushed over the existing
 * 'audit_log' Socket.IO event. Capped to the newest `limit` items.
 * The logs API is role-gated; for members the seed just stays empty.
 */
export default function useActivityFeed(limit = 20) {
  const [items, setItems] = useState<ActivityItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/logs?page=1&limit=${Math.min(limit, 10)}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data.logs)) setItems(data.logs);
      } catch { /* feed stays empty */ }
    })();
    return () => { cancelled = true; };
  }, [limit]);

  const onLog = useCallback((log: ActivityItem) => {
    setItems((prev) => [log, ...prev].slice(0, limit));
  }, [limit]);

  useLiveUpdates([], noop, onLog);

  return items;
}
