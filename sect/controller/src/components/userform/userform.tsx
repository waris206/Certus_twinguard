import { useEffect, useState } from 'react';
import { User as UserType } from '@/types/user';
import { Group as GroupType } from '@/types/group';
import { checkUserEditAccess } from '@/utils/userEditAccess';
import { useSession } from 'next-auth/react';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { ChevronDownIcon } from '@/components/icons/Icons';

export default function UserFormModal({ closeModal, initialValues }: { closeModal: () => void, initialValues?: UserType }) {
  const { data: session } = useSession();
  const toast = useToast();
  const role = session?.user.role;
  const initialUserAccountStatus = initialValues?.status;

  const [formData, setFormData] = useState<UserType>({
    _id: initialValues?._id || '',
    name: initialValues?.name || '',
    email: initialValues?.email || '',
    role: initialValues?.role || 'member',
    image: initialValues?.image || '',
    groups: initialValues?.groups || [],
    status: initialUserAccountStatus === undefined ? true : initialUserAccountStatus,
    ip: initialValues?.ip || '',
  });

  const [userStatus, setUserStatus] = useState<string>(formData.status ? 'en' : 'dis');
  const [newPassword, setNewPassword] = useState('');   // empty = keep the current password
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const [groups, setGroups] = useState<GroupType[]>([]);
  const [selectedGroups, setSelectedGroups] = useState<string[]>(initialValues?.groups || []);

  useEffect(() => {
    const fetchGroups = async () => {
      const res = await fetch('/api/group');
      const data = await res.json();
      setGroups(data.groups || []);
    }
    fetchGroups();
  }, []);

  const handleGroupChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { value } = e.target;
    if (selectedGroups.includes(value)) {
      setSelectedGroups(selectedGroups.filter((selectedGroup) => selectedGroup !== value));
    } else {
      setSelectedGroups([...selectedGroups, value]);
    }
  };

  const [isDropdownOpen, setDropdownOpen] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormData((prevData) => ({ ...prevData, groups: selectedGroups }));
    const dataToSend = { ...formData, groups: selectedGroups, ...(newPassword ? { password: newPassword } : {}) };

    const response = await fetch('/api/user', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dataToSend),
    });
    if (response.ok) toast.success(`Saved changes to ${formData.name || formData.email}`);
    else toast.error('Could not save the user. Check the details and try again.');

    closeModal();
  };

  const handleDelete = async () => {
    const response = await fetch('/api/user', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData),
    });
    if (response.ok) toast.success(`Deleted ${formData.name || formData.email}`);
    else toast.error('Could not delete the user. Check your connection and try again.');
    setConfirmDelete(false);
    closeModal();
  };

  return (
    <>
      <Modal
        title="Edit User"
        onClose={closeModal}
        maxWidth="max-w-xl"
        footer={
          <>
            <button type="button" className="btn-destructive mr-auto" onClick={() => setConfirmDelete(true)}>
              Delete User
            </button>
            <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
            <button type="submit" form="user-form" className="btn-primary">Save Changes</button>
          </>
        }
      >
        <form id="user-form" onSubmit={handleSubmit} className="pb-2">
          <div className="mb-5 flex items-center gap-3">
            {formData.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={formData.image} alt="" className="h-12 w-12 rounded-full object-cover" />
            ) : (
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-fill-2 text-title text-ink" aria-hidden="true">
                {formData.email[0]?.charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="truncate font-medium text-ink">{formData.name || formData.email.split('@')[0]}</p>
              <p className="truncate text-secondary text-ink-2">{formData.email}</p>
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label htmlFor="name" className="label">Name</label>
              <input
                type="text"
                name="name"
                id="name"
                value={formData.name}
                onChange={handleChange}
                className="field"
                placeholder="Full name"
                required
              />
            </div>

            <div>
              <label htmlFor="newPassword" className="label">New password</label>
              <input
                type="password"
                name="newPassword"
                id="newPassword"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="field"
                placeholder="Leave empty to keep the current one"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="role" className="label">Role</label>
                <select name="role" id="role" value={formData.role} onChange={handleChange} className="field" required>
                  {role && checkUserEditAccess(role, "admin") && <option value="admin">Admin</option>}
                  {role && checkUserEditAccess(role, "manager") && <option value="manager">Manager</option>}
                  {role && checkUserEditAccess(role, "member") && <option value="member">Member</option>}
                </select>
              </div>
              <div>
                <label htmlFor="status" className="label">Status</label>
                <select
                  name="status"
                  id="status"
                  value={userStatus}
                  onChange={(e) => {
                    setUserStatus(e.target.value);
                    setFormData((prevData) => ({ ...prevData, status: e.target.value === 'en' }));
                  }}
                  className="field"
                  required
                >
                  <option value="en">Enabled</option>
                  <option value="dis">Disabled</option>
                </select>
              </div>
            </div>

            <div>
              <button
                type="button"
                className="btn-secondary w-full justify-between"
                onClick={() => setDropdownOpen(!isDropdownOpen)}
                aria-expanded={isDropdownOpen}
                aria-controls="user-groups-list"
              >
                <span>Groups <span className="ml-1 font-normal text-ink-2">{selectedGroups.length} selected</span></span>
                <ChevronDownIcon className={`transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`} />
              </button>
              {isDropdownOpen && (
                <div id="user-groups-list" className="mt-2 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-line p-2">
                  {groups.length === 0 && <p className="px-2 py-1 text-secondary text-ink-2">No groups yet.</p>}
                  {groups.map((group) => (
                    <label
                      key={group._id}
                      className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-fill"
                    >
                      <input
                        type="checkbox"
                        checked={selectedGroups.includes(group._id)}
                        onChange={handleGroupChange}
                        value={group._id}
                        className="h-4 w-4 accent-accent"
                      />
                      <span className={selectedGroups.includes(group._id) ? 'font-medium text-ink' : 'text-ink'}>
                        {group.name}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>
        </form>
      </Modal>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete User?"
          body={`${formData.name || formData.email} (${formData.email}) will lose all access. This cannot be undone.`}
          confirmLabel="Delete User"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
