"use client";
import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { User as UserType } from "@/types/user";
import ProfileCard from "@/components/Profilecards/profilecard";
import UserFormModal from '@/components/userform/userform';
import UserInviteModel from '@/components/userform/userinvite';
import { checkUserEditAccess } from '@/utils/userEditAccess';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import useLiveUpdates from '@/hooks/useLiveUpdates';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import StatusDot from '@/components/ui/StatusDot';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import SearchField from '@/components/ui/SearchField';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { useToast } from '@/components/ui/Toast';
import { EditIcon, PlusIcon } from '@/components/icons/Icons';

export default function User() {
  const { data: session } = useSession();
  const router = useRouter();
  const toast = useToast();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  const predefinedRoles = ['admin', 'manager', 'member'];
  const initialCountState = Object.fromEntries(predefinedRoles.map((role) => [role, 0]));
  const [users, setUsers] = useState<UserType[]>([]);
  const [loaded, setLoaded] = useState(false);

  const fetchUsers = async () => {
    const response = await fetch('/api/user');
    const data = await response.json();
    setUsers((data.users || []) as UserType[]);
    setLoaded(true);
  };
  const [searchTerm, setSearchTerm] = useState<string>('');

  // Live, case-insensitive filter on name or email — no button needed.
  const visibleUsers = searchTerm.trim()
    ? users.filter((u) => {
        const term = searchTerm.trim().toLowerCase();
        return u.name.toLowerCase().includes(term) || u.email?.toLowerCase().includes(term);
      })
    : users;

  // Pending self-service access requests (admins approve/deny → creates the user).
  type AccessRequest = { email: string; name?: string; reason?: string; createdAt?: string };
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [denyTarget, setDenyTarget] = useState<AccessRequest | null>(null);
  const fetchRequests = async () => {
    if (!privilegeCheck()) return;
    try {
      const res = await fetch('/api/signup');
      if (!res.ok) return;
      const data = await res.json();
      setRequests(data.requests || []);
    } catch { /* ignore */ }
  };
  const handleRequest = async (email: string, action: 'approve' | 'deny') => {
    const res = await fetch('/api/signup', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, action }),
    });
    if (res.ok && action === 'approve') {
      toast.success(`Access approved. ${email} can now sign in.`);
    } else if (res.ok) {
      toast.info(`Request from ${email} denied`);
    } else {
      toast.error('Could not update the request. Check your connection and try again.');
    }
    fetchRequests();
    fetchUsers();
  };

  useEffect(() => {
    fetchUsers();
  }, []);

  // Session role loads asynchronously; fetch pending requests once we know the
  // viewer is privileged (and re-fetch if the role changes).
  useEffect(() => {
    fetchRequests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role]);

  // Live-refresh the list when users change anywhere (another tab, the API, a connector).
  useLiveUpdates(['users'], fetchUsers);

  const countedUsers: Record<string, boolean> = {};

  const usersCountByRole = users.reduce((countState, user) => {
    const { role, _id } = user;

    // Check if the user ID is not already counted
    if (!countedUsers[_id]) {
      countState[role] = (countState[role] || 0) + 1;
      countedUsers[_id] = true;
    }

    return countState;
  }, { ...initialCountState });

  const roleSummary = Object.keys(usersCountByRole)
    .filter((r) => usersCountByRole[r] > 0)
    .map((r) => `${usersCountByRole[r]} ${r}${usersCountByRole[r] !== 1 ? 's' : ''}`)
    .join(' · ');

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [values, setValues] = useState<UserType>({} as UserType);

  const openModal = () => {
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    fetchUsers();
  };

  const openEditModal = () => {
    setIsEditModalOpen(true);
  };

  const closeEditModal = () => {
    setIsEditModalOpen(false);
    fetchUsers();
  };

  // Command-palette entry point: /users?new=1 opens the invite modal once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') {
      setIsModalOpen(true);
      router.replace('/users');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <PageHeader
        title="Users"
        eyebrow="Access"
        art="users"
        count={loaded ? users.length : undefined}
        stats={[
          { label: usersCountByRole.admin === 1 ? 'admin' : 'admins', value: usersCountByRole.admin },
          { label: usersCountByRole.manager === 1 ? 'manager' : 'managers', value: usersCountByRole.manager },
          { label: usersCountByRole.member === 1 ? 'member' : 'members', value: usersCountByRole.member },
        ]}
        subtitle="Who can sign in, and what each person can change."
        actions={
          <button
            type="button"
            className="btn-primary btn-lg"
            onClick={openModal}
            disabled={!privilegeCheck()}
          >
            <PlusIcon /> New User
          </button>
        }
      />

      {isModalOpen && <UserInviteModel closeModal={closeModal} />}
      {isEditModalOpen && <UserFormModal closeModal={closeEditModal} initialValues={values} />}

      {/* Pending access requests (admins) */}
      {privilegeCheck() && requests.length > 0 && (
        <section className="card mb-6 overflow-hidden" aria-labelledby="requests-title">
          <div className="flex items-center gap-2 px-4 pb-2 pt-4">
            <h2 id="requests-title" className="text-title text-ink">Access requests</h2>
            <span className="tag">{requests.length} pending</span>
          </div>
          <ul className="divide-y divide-line border-t border-line">
            {requests.map((r) => (
              <li key={r.email} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate font-medium text-ink">{r.name || r.email.split('@')[0]}</p>
                  <p className="truncate text-secondary text-ink-2">{r.email}</p>
                  {r.reason && <p className="mt-0.5 truncate text-secondary text-ink-2">“{r.reason}”</p>}
                </div>
                <div className="flex shrink-0 gap-2">
                  <button type="button" onClick={() => handleRequest(r.email, 'approve')} className="btn-primary">Approve</button>
                  <button type="button" onClick={() => setDenyTarget(r)} className="btn-destructive">Deny</button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {denyTarget && (
        <ConfirmDialog
          title="Deny Access Request?"
          body={`${denyTarget.name || denyTarget.email} will not be able to sign in. They can request access again later.`}
          confirmLabel="Deny Request"
          danger
          onConfirm={() => {
            handleRequest(denyTarget.email, 'deny');
            setDenyTarget(null);
          }}
          onCancel={() => setDenyTarget(null)}
        />
      )}

      <div className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchField value={searchTerm} onChange={setSearchTerm} placeholder="Search by name or email" label="Search users" />
          {roleSummary && <p className="text-secondary text-ink-2">{roleSummary}</p>}
        </div>

        {!loaded ? (
          <ListSkeleton />
        ) : visibleUsers.length > 0 ? (
          <ul className="divide-y divide-line">
            {visibleUsers.map((profile) => {
              const canEdit = !!role && checkUserEditAccess(role, profile.role) && privilegeCheck();
              return (
                <li key={profile._id} className="flex items-center gap-3 px-4 py-2.5 hover:bg-fill">
                  <ProfileCard user={profile} />
                  <StatusDot ok={!!profile.status} label={profile.status ? 'Enabled' : 'Disabled'} />
                  <button
                    type="button"
                    className="btn-icon"
                    aria-label={`Edit ${profile.name || profile.email}`}
                    title="Edit"
                    onClick={() => {
                      setValues(profile);
                      openEditModal();
                    }}
                    disabled={!canEdit}
                  >
                    <EditIcon />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : users.length === 0 ? (
          <EmptyState
            bare
            variant="users"
            title="No users yet"
            hint="Invite a teammate and they will get an email to join."
            action={
              privilegeCheck() ? (
                <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New User</button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            bare
            variant="search"
            title={`No users match “${searchTerm}”`}
            hint="Check the spelling or try a different name or email."
          />
        )}
      </div>
    </div>
  );
}
