"use client";
import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { User as UserType } from '@/types/user';
import { Group as GroupType } from '@/types/group';
import GroupModal from '@/components/Groupform/Groupform';
import GroupCreationModal from '@/components/Groupform/Groupcreate';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import useLiveUpdates from '@/hooks/useLiveUpdates';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import SearchField from '@/components/ui/SearchField';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { useToast } from '@/components/ui/Toast';
import { ChevronRightIcon, PlusIcon, TrashIcon } from '@/components/icons/Icons';

export default function Content() {
  const { data: session } = useSession();
  const router = useRouter();
  const toast = useToast();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  const [users, setUsers] = useState<UserType[]>([]);
  const [groups, setGroups] = useState<GroupType[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ group: GroupType; user: UserType } | null>(null);

  const fetchUsers = async () => {
    const res = await fetch('/api/user');
    const data = await res.json();
    setUsers(data.users || []);
  }

  const fetchGroups = async () => {
    const res = await fetch('/api/group');
    const data = await res.json();
    setGroups(data.groups || []);
    setLoaded(true);
  }

  useEffect(() => {
    fetchUsers();
    fetchGroups();
  }, []);

  useLiveUpdates(['users', 'groups'], (collection) => {
    if (collection === 'users') fetchUsers();
    else fetchGroups();
  });

  const handleDeleteUser = async (groupId: string, userId: string) => {
    const res = await fetch(`/api/group/user`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ group: groupId, user: userId }),
    });
    if (res.ok) toast.success('Member removed from the group');
    else toast.error('Could not remove the member. Check your connection and try again.');

    fetchUsers();
    fetchGroups();
  };

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);

  const openModal = () => {
    setIsModalOpen(true);
  };
  const closeModal = () => {
    setIsModalOpen(false);
    fetchUsers();
    fetchGroups();
  };
  const openEditModal = () => {
    setIsEditModalOpen(true);
  };
  const closeEditModal = () => {
    setIsEditModalOpen(false);
    fetchUsers();
    fetchGroups();
  };
  const [searchTerm, setSearchTerm] = useState('');
  const filteredGroups = groups.filter(group =>
    group.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    users.some(user =>
      user.groups.includes(group._id) &&
      (user.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        user.email.toLowerCase().includes(searchTerm.toLowerCase()))
    )
  );

  // Command-palette entry point: /groups?new=1 opens the create modal once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') {
      setIsModalOpen(true);
      router.replace('/groups');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <PageHeader
        title="Groups"
        eyebrow="Access"
        art="groups"
        count={loaded ? groups.length : undefined}
        stats={[
          { label: groups.length === 1 ? 'group' : 'groups', value: groups.length },
          { label: users.length === 1 ? 'user' : 'users', value: users.length },
        ]}
        subtitle="Collect users so policies can target them together."
        actions={
          <button
            type="button"
            className="btn-primary btn-lg"
            onClick={openModal}
            disabled={!privilegeCheck()}
          >
            <PlusIcon /> New Group
          </button>
        }
      />

      {isModalOpen && <GroupCreationModal closeModal={closeModal} />}

      {removeTarget && (
        <ConfirmDialog
          title="Remove Member?"
          body={`${removeTarget.user.name || removeTarget.user.email} will be removed from “${removeTarget.group.name}”. Policies that target this group will no longer apply to them.`}
          confirmLabel="Remove Member"
          danger
          onConfirm={() => {
            handleDeleteUser(removeTarget.group._id, removeTarget.user._id);
            setRemoveTarget(null);
          }}
          onCancel={() => setRemoveTarget(null)}
        />
      )}

      <div className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchField value={searchTerm} onChange={setSearchTerm} placeholder="Search groups or members" label="Search groups" />
          <p className="text-secondary text-ink-2">{groups.length} {groups.length === 1 ? 'group' : 'groups'}</p>
        </div>

        {!loaded ? (
          <ListSkeleton />
        ) : filteredGroups.length > 0 ? (
          <ul className="stagger divide-y divide-line">
            {filteredGroups.map((group) => {
              const members = users.filter((user) => user.groups.includes(group._id));
              const expanded = expandedGroup === group._id;
              return (
                <li key={group._id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-fill"
                    onClick={() => setExpandedGroup(prev => (prev === group._id ? null : group._id))}
                    aria-expanded={expanded}
                  >
                    <ChevronRightIcon className={`shrink-0 text-ink-2 transition-transform ${expanded ? 'rotate-90' : ''}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{group.name}</span>
                      <span className="block text-secondary text-ink-2">
                        {members.length} {members.length === 1 ? 'member' : 'members'}
                      </span>
                    </span>
                  </button>

                  {expanded && (
                    <div className="border-t border-line bg-fill px-4 py-3">
                      {members.length === 0 && <p className="text-sm text-ink-2">No members yet.</p>}
                      <ul className="space-y-1">
                        {members.map((user) => (
                          <li key={user._id} className="flex items-center gap-3 rounded-lg px-2 py-1.5">
                            {user.image ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={user.image} alt="" className="h-8 w-8 rounded-full object-cover" />
                            ) : (
                              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-sm font-medium text-ink" aria-hidden="true">
                                {user.email[0].toUpperCase()}
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-ink">{user.name}</p>
                              <p className="truncate text-secondary text-ink-2">{user.email}</p>
                            </div>
                            <button
                              type="button"
                              aria-label={`Remove ${user.name} from ${group.name}`}
                              title="Remove from group"
                              className="btn-icon is-danger"
                              onClick={() => setRemoveTarget({ group, user })}
                              disabled={!privilegeCheck()}
                            >
                              <TrashIcon />
                            </button>
                          </li>
                        ))}
                      </ul>
                      <div className="mt-3 flex justify-end">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={!privilegeCheck()}
                          onClick={openEditModal}
                        >
                          Edit Group
                        </button>
                        {isEditModalOpen && <GroupModal closeModal={closeEditModal} currentGroup={group} />}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : groups.length === 0 ? (
          <EmptyState
            bare
            variant="groups"
            title="No groups yet"
            hint="Create a group, add users, then point a policy at the whole team."
            action={
              privilegeCheck() ? (
                <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New Group</button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            bare
            variant="search"
            title={`No groups match “${searchTerm}”`}
            hint="Search also looks through member names and emails."
          />
        )}
      </div>
    </div>
  );
}
