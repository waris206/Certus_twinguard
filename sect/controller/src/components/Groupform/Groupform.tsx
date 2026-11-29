import React, { useState, useEffect } from 'react';
import { Group as GroupType } from '@/types/group';
import { User as UserType } from '@/types/user';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';

function Avatar({ user }: { user: UserType }) {
  return user.image ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={user.image} alt="" className="h-8 w-8 rounded-full object-cover" />
  ) : (
    <div className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-sm font-medium text-ink" aria-hidden="true">
      {user.email[0].toUpperCase()}
    </div>
  );
}

export default function GroupModal({
  closeModal,
  currentGroup,
}: {
  closeModal: () => void;
  currentGroup?: GroupType;
}) {
  const toast = useToast();
  const [formData, setFormData] = useState({ name: currentGroup?.name || '' });
  const [groupUsers, setGroupUsers] = useState<UserType[]>([]);
  const [availableUsers, setAvailableUsers] = useState<UserType[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const setUsers = async () => {
    const res = await fetch('/api/user');
    const data = await res.json();
    const users = data.users || [];

    // Initially, set groupUsers based on the users in the current group
    const initialGroupUsers = users.filter((user: UserType) => user.groups.includes(currentGroup?._id || ''));
    setGroupUsers(initialGroupUsers);

    // Initially, set availableUsers as users not in the current group
    const usersNotInGroup = users.filter((user: UserType) => !initialGroupUsers.includes(user));
    setAvailableUsers(usersNotInGroup);
  };

  useEffect(() => {
    setUsers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const handleUserSelect = (selectedUserId: string) => {
    const selectedUser = availableUsers.find((user) => user._id === selectedUserId);

    if (selectedUser) {
      setGroupUsers((prevGroupUsers) => [...prevGroupUsers, selectedUser]);
      setAvailableUsers((prevAvailableUsers) =>
        prevAvailableUsers.filter((user) => user._id !== selectedUserId)
      );
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch(`/api/group/users`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: currentGroup?._id,
        users: groupUsers.map((user) => user._id),
      }),
    });
    if (res.ok) toast.success(`Group “${formData.name}” saved`);
    else toast.error('Could not save the group. Check your connection and try again.');
    closeModal();
  };

  const handleDelete = async () => {
    const response = await fetch(`/api/group`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _id: currentGroup?._id }),
    });
    if (response.ok) toast.success(`Group “${formData.name}” deleted`);
    else toast.error('Could not delete the group. Check your connection and try again.');
    setConfirmDelete(false);
    closeModal();
  };

  return (
    <>
      <Modal
        title="Edit Group"
        onClose={closeModal}
        maxWidth="max-w-md"
        footer={
          <>
            <button type="button" className="btn-destructive mr-auto" onClick={() => setConfirmDelete(true)}>
              Delete Group
            </button>
            <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
            <button type="submit" form="group-edit-form" className="btn-primary">Save Changes</button>
          </>
        }
      >
        <form id="group-edit-form" className="flex flex-col pb-2" onSubmit={handleSubmit}>
          <label htmlFor="name" className="label">Name</label>
          <input
            type="text"
            name="name"
            id="name"
            onChange={handleChange}
            value={formData.name}
            className="field mb-4"
            placeholder="Group name"
            required
          />

          <p className="label">
            Members <span className="font-normal text-ink-2">{groupUsers.length}</span>
          </p>
          <ul className="mb-4 flex flex-wrap gap-2">
            {groupUsers.length === 0 && <li className="text-secondary text-ink-2">No members yet.</li>}
            {groupUsers.map((user) => (
              <li key={user._id} className="flex items-center gap-2 rounded-full border border-line bg-fill py-1 pl-1 pr-3">
                <Avatar user={user} />
                <span className="text-sm text-ink">{user.name}</span>
              </li>
            ))}
          </ul>

          {availableUsers.length > 0 && (
            <>
              <p className="label">Add users</p>
              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-line p-2">
                {availableUsers.map((user) => (
                  <li key={user._id}>
                    <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-fill">
                      <input
                        type="radio"
                        name="selectedUser"
                        value={user._id}
                        onChange={() => handleUserSelect(user._id)}
                        className="h-4 w-4 accent-accent"
                      />
                      <Avatar user={user} />
                      <span className="min-w-0 truncate text-sm text-ink">{user.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </form>
      </Modal>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete Group?"
          body={`“${formData.name}” will be deleted and policies that target it will stop matching. This cannot be undone.`}
          confirmLabel="Delete Group"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
