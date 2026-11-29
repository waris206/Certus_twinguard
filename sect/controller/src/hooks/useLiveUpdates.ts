'use client'
import { useEffect, useRef } from 'react';
import { io as ioClient, Socket } from 'socket.io-client';

type AuditLogEvent = Record<string, any>;

/**
 * Subscribes the admin console to the read-only 'dashboard' Socket.IO room.
 *
 * @param collections Mongo collections to watch (e.g. ['users']); when the
 *                    server pings a change on one of them, onChange fires.
 * @param onChange    Called with the changed collection name — typically the
 *                    page's existing refetch function.
 * @param onAuditLog  Optional: called with each new audit-log entry (monitoring page).
 */
export default function useLiveUpdates(
  collections: string[],
  onChange: (collection: string) => void,
  onAuditLog?: (log: AuditLogEvent) => void,
) {
  // Keep latest callbacks without re-connecting the socket on each render.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onAuditLogRef = useRef(onAuditLog);
  onAuditLogRef.current = onAuditLog;
  const collectionsRef = useRef(collections);
  collectionsRef.current = collections;

  useEffect(() => {
    let socket: Socket | null = null;
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch('/api/socket-token');
        if (!res.ok || cancelled) return;
        const { token } = await res.json();

        socket = ioClient({ transports: ['websocket', 'polling'] });
        socket.on('connect', () => {
          socket?.emit('register_dashboard', { token });
        });
        socket.on('db_change', ({ collection }: { collection: string }) => {
          if (collectionsRef.current.includes(collection)) {
            onChangeRef.current(collection);
          }
        });
        socket.on('audit_log', (log: AuditLogEvent) => {
          onAuditLogRef.current?.(log);
        });
      } catch (err) {
        console.error('Live updates unavailable:', err);
      }
    })();

    return () => {
      cancelled = true;
      socket?.disconnect();
    };
  }, []);
}
