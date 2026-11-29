"use client";
import React, { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { useToast } from '@/components/ui/Toast';

type Device = {
  _id: string;
  deviceId: string;
  userId: string;
  deviceType: 'client' | 'connector';
  deviceName: string;
  lastSeen: string;
  isActive: boolean;
  isRevoked: boolean;
};

export default function DevicesPage() {
  const { data: session } = useSession();
  const toast = useToast();
  const role = session?.user.role;
  const canEdit = !!role && clientSideEditAccess(role);

  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  async function getData() {
    const res = await fetch('/api/device');
    const data = await res.json();
    setDevices(data.devices || []);
    setLoading(false);
  }

  useEffect(() => {
    getData();
  }, []);

  const restoreAccess = async (deviceId: string) => {
    setRestoringId(deviceId);
    try {
      const res = await fetch('/api/device', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const message = body?.error || 'Could not restore access. Check that you have the Admin role, then try again.';
        toast.error(message);
      } else {
        toast.success('Access restored. Restart the client so it can connect again.');
        await getData();
      }
    } catch {
      toast.error('Could not restore access. Check your connection and try again.');
    } finally {
      setRestoringId(null);
    }
  };

  const revokedCount = devices.filter((d) => d.isRevoked).length;

  return (
    <div>
      <PageHeader
        title="Devices"
        eyebrow="Access"
        art="device"
        count={loading ? undefined : devices.length}
        stats={[
          { label: 'active', value: devices.filter((d) => d.isActive && !d.isRevoked).length },
          { label: 'revoked', value: revokedCount },
        ]}
        subtitle="Every paired device, and whether it may still connect."
      />

      {loading ? (
        <div className="card"><ListSkeleton /></div>
      ) : devices.length === 0 ? (
        <EmptyState
          variant="connectors"
          title="No devices yet"
          hint="A device appears here once a client or connector finishes pairing."
        />
      ) : (
        <div className="card overflow-hidden">
          <table className="table">
            <thead>
              <tr>
                <th>Device</th>
                <th>Type</th>
                <th>User</th>
                <th>Last seen</th>
                <th>Status</th>
                <th className="actions"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => (
                <tr key={d._id}>
                  <td data-label="Device">
                    <div className="sm:text-left">
                      <div className="font-medium text-ink">{d.deviceName || 'Unnamed device'}</div>
                      <div className="mono text-secondary text-ink-2 [overflow-wrap:anywhere]">{d.deviceId}</div>
                    </div>
                  </td>
                  <td data-label="Type" className="capitalize">{d.deviceType}</td>
                  <td data-label="User">{d.deviceType === 'connector' ? '—' : d.userId}</td>
                  <td data-label="Last seen" className="text-ink-2 sm:whitespace-nowrap">{d.lastSeen ? new Date(d.lastSeen).toLocaleString() : '—'}</td>
                  <td data-label="Status">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={`status-dot ${d.isRevoked ? 'status-dot-down' : d.isActive ? 'status-dot-ok' : 'status-dot-idle'}`}
                        aria-hidden="true"
                      />
                      {d.isRevoked ? 'Revoked' : d.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="actions">
                    {d.isRevoked && (
                      <button
                        type="button"
                        disabled={!canEdit || restoringId === d.deviceId}
                        onClick={() => restoreAccess(d.deviceId)}
                        className="btn-secondary"
                        title={!canEdit ? 'Admin role required' : 'Clear the revoke so this device can pair again'}
                      >
                        {restoringId === d.deviceId ? 'Restoring…' : 'Restore Access'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
