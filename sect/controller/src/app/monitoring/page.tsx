'use client'
import React, { useCallback, useEffect, useState } from 'react';
import useLiveUpdates from '@/hooks/useLiveUpdates';
import PageHeader from '@/components/ui/PageHeader';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { collapseActivity } from '@/components/activityFormat';

interface LogEntry {
  _id: string;
  level: 'info' | 'warn' | 'error';
  actor: string;
  action: string;
  message: string;
  createdAt: string;
}

interface LogCounts {
  total: number;
  warnings: number;
  errors: number;
}

// A dot plus a word for every row; info is the quiet default.
const DOT = { danger: 'status-dot-down', warn: 'status-dot-warn' };

export default function MonitoringPage() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [counts, setCounts] = useState<LogCounts>({ total: 0, warnings: 0, errors: 0 });
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);

  const fetchLogs = useCallback(async (targetPage: number) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/logs?page=${targetPage}&limit=25`);
      const data = await res.json();
      if (res.ok) {
        setLogs(data.logs);
        setCounts(data.counts);
        setTotalPages(data.totalPages);
      }
    } catch (err) {
      console.error('Error fetching logs:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchLogs(page);
  }, [page, fetchLogs]);

  // New audit entries stream in live; refresh the current page and counts.
  useLiveUpdates([], () => {}, () => fetchLogs(page));

  return (
    <div>
      <PageHeader
        title="Monitoring"
        eyebrow="Audit"
        art="network"
        stats={[
          { label: counts.total === 1 ? 'log' : 'logs', value: counts.total },
          { label: counts.warnings === 1 ? 'warning' : 'warnings', value: counts.warnings },
          { label: counts.errors === 1 ? 'error' : 'errors', value: counts.errors },
        ]}
        subtitle="Audit trail of console, connector and client events."
        actions={
          <button type="button" onClick={() => fetchLogs(page)} className="btn-secondary btn-lg">
            Refresh
          </button>
        }
      />

      <div className="card overflow-hidden">
        <div className="border-b border-line p-3">
          <p className="text-secondary text-ink-2">
            {counts.total} logs · {counts.warnings} {counts.warnings === 1 ? 'warning' : 'warnings'} · {counts.errors} {counts.errors === 1 ? 'error' : 'errors'}
          </p>
        </div>

        {loading && logs.length === 0 ? (
          <ListSkeleton rows={6} />
        ) : logs.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-ink-2">
            No activity recorded yet. Creating networks, connectors or policies will show up here.
          </p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Level</th>
                <th>Time</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {collapseActivity(logs).map(({ entry: log, display, count }) => (
                <tr key={log._id}>
                  <td data-label="Level">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={`status-dot ${display.status ? DOT[display.status.tone] : 'status-dot-idle'}`} aria-hidden="true" />
                      {display.status ? display.status.word : 'Info'}
                    </span>
                  </td>
                  <td data-label="Time" className="whitespace-nowrap text-ink-2">{new Date(log.createdAt).toLocaleString()}</td>
                  <td data-label="Actor">{display.actor}</td>
                  <td data-label="Action" className="text-ink-2">{log.action}</td>
                  <td data-label="Message">
                    {display.text}
                    {count > 1 && <span className="text-secondary text-ink-2"> ×{count}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-end gap-3 border-t border-line p-3 text-sm">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="btn-secondary"
            >
              Previous
            </button>
            <span className="text-ink-2">Page {page} of {totalPages}</span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="btn-secondary"
            >
              Next
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
