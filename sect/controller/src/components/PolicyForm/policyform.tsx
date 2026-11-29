"use client"
import React, { useState, useEffect } from 'react';
import { Policy as PolicyType } from '@/types/policy';
import { Resource as ResourceType } from '@/types/resource';
import { Group as GroupType } from '@/types/group';
import { User as UserType } from '@/types/user';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { CloseIcon } from '@/components/icons/Icons';

const STEPS = ['Details', 'Subjects', 'Resources'];

export default function PolicyModal({
    closeModal,
    editMode = false,
    currentPolicy = {} as PolicyType,
}: {
    closeModal: () => void;
    editMode?: boolean;
    currentPolicy?: PolicyType;
}) {
    const toast = useToast();
    const [formData, setFormData] = useState({
        name: currentPolicy?.name || '',
        description: currentPolicy?.description || '',
        type: currentPolicy?.type || '',
        ids: currentPolicy?.ids || [],
        resourceIds: currentPolicy?.resourceIds || [],
    });
    const [activeTab, setActiveTab] = useState<'group' | 'user'>('group');

    const handleTabChange = (tab: 'group' | 'user') => {
        setActiveTab(tab);
    };
    const [resources, setResources] = useState<ResourceType[]>([]);
    const [groups, setGroups] = useState<GroupType[]>([]);
    const [users, setUsers] = useState<UserType[]>([]);

    const [selectedResources, setSelectedResources] = useState<ResourceType[]>([]);
    const [selectedGroups, setSelectedGroups] = useState<GroupType[]>([]);
    const [selectedUsers, setSelectedUsers] = useState<UserType[]>([]);

    const [confirmDelete, setConfirmDelete] = useState(false);

    const [activeStep, setActiveStep] = useState(1);
    const totalSteps = 3;

    const handleNextStep = () => {
        if (activeStep < totalSteps) {
            setActiveStep(activeStep + 1);
        }
    };

    const handlePrevStep = () => {
        if (activeStep > 1) {
            setActiveStep(activeStep - 1);
        }
    };
    const [searchTerm, setSearchTerm] = useState('');

    //user search functions
    const filterUsers = (userList: any[]) => {
        return userList.filter(user =>
            user.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
            user.email.toLowerCase().includes(searchTerm.toLowerCase())
        );
    };
    // Find matching selected users and move them to the top
    const matchingSelectedUsers = filterUsers(selectedUsers);
    const remainingSelectedUsers = selectedUsers.filter(user => !matchingSelectedUsers.includes(user));
    const updatedSelectedUsers = [...matchingSelectedUsers, ...remainingSelectedUsers];
    // Find matching available users and move them to the top
    const matchingAvailableUsers = filterUsers(users);
    const remainingAvailableUsers = users.filter(user => !matchingAvailableUsers.includes(user));
    const updatedAvailableUsers = [...matchingAvailableUsers, ...remainingAvailableUsers];

    //Group search functions
    const filterGroups = (groupList: any[]) => {
        return groupList.filter(group => group.name.toLowerCase().includes(searchTerm.toLowerCase()));
    };
    const matchingSelectedGroups = filterGroups(selectedGroups);
    const remainingSelectedGroups = selectedGroups.filter(group => !matchingSelectedGroups.includes(group));
    const updatedSelectedGroups = [...matchingSelectedGroups, ...remainingSelectedGroups];
    const matchingAvailableGroups = filterGroups(groups);
    const remainingAvailableGroups = groups.filter(group => !matchingAvailableGroups.includes(group));
    const updatedAvailableGroups = [...matchingAvailableGroups, ...remainingAvailableGroups];

    //Resource search functions
    const filterResources = (resourceList: any[]) => {
        return resourceList.filter(resource => resource.name.toLowerCase().includes(searchTerm.toLowerCase()));
    };
    const matchingSelectedResources = filterResources(selectedResources);
    const remainingSelectedResources = selectedResources.filter(resource => !matchingSelectedResources.includes(resource));
    const updatedSelectedResources = [...matchingSelectedResources, ...remainingSelectedResources];
    const matchingAvailableResources = filterResources(resources);
    const remainingAvailableResources = resources.filter(resource => !matchingAvailableResources.includes(resource));
    const updatedAvailableResources = [...matchingAvailableResources, ...remainingAvailableResources];

    const handleSearchKeyDown = (e: { key: string; preventDefault: () => void; }) => {
        // If the pressed key is Enter, prevent the form submission
        if (e.key === 'Enter') {
            e.preventDefault();
        }
    };
    const handleResourceSelect = (resourceId: string) => {
        const resource = resources.find((resource) => resource._id === resourceId);
        if (resource) {
            setSelectedResources((prevSelectedResources) => [...prevSelectedResources, resource]);
        }
    };

    const handleResourceRemove = (resourceId: string) => {
        setSelectedResources((prevSelectedResources) =>
            prevSelectedResources.filter((resource) => resource._id !== resourceId)
        );
    };

    const handleGroupSelect = (groupId: string) => {
        const group = groups.find((group) => group._id === groupId);
        if (group) {
            setSelectedGroups((prevSelectedGroups) => [...prevSelectedGroups, group]);
        }
    };

    const handleGroupRemove = (groupId: string) => {
        setSelectedGroups((prevSelectedGroups) =>
            prevSelectedGroups.filter((group) => group._id !== groupId)
        );
    }

    const handleUserSelect = (userId: string) => {
        const user = users.find((user) => user._id === userId);
        if (user) {
            setSelectedUsers((prevSelectedUsers) => [...prevSelectedUsers, user]);
        }
    };

    const handleUserRemove = (userId: string) => {
        setSelectedUsers((prevSelectedUsers) =>
            prevSelectedUsers.filter((user) => user._id !== userId)
        );
    }

    const fetchResources = async () => {
        const res = await fetch('/api/resource');
        const data = await res.json();
        const resources = data.resources || [];
        setResources(resources);

        if (editMode) {
            const _selectedResources = resources.filter((resource: ResourceType) => currentPolicy.resourceIds.includes(resource._id));
            setSelectedResources(_selectedResources);
        }
    };

    const fetchUsers = async () => {
        const res = await fetch('/api/user');
        const data = await res.json();
        const users = data.users || [];
        setUsers(users);

        if (editMode) {
            const _selectedUsers = users.filter((user: UserType) => currentPolicy.ids.includes(user._id));
            setSelectedUsers(_selectedUsers);
        }
    };

    const fetchGroups = async () => {
        const res = await fetch('/api/group');
        const data = await res.json();
        const groups = data.groups || [];
        setGroups(groups);

        if (editMode) {
            const _selectedGroups = groups.filter((group: GroupType) => currentPolicy.ids.includes(group._id));
            setSelectedGroups(_selectedGroups);
        }
    };

    useEffect(() => {
        fetchResources();
        fetchGroups();
        fetchUsers();

        if (editMode) {
            if (currentPolicy.type === 'group') {
                setActiveTab('group');
            }
            else {
                setActiveTab('user');
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const { name, value } = e.target;
        setFormData((prevData) => ({ ...prevData, [name]: value }));
    };

    const submitPolicy = async (type: 'group' | 'user') => {
        const body = JSON.stringify({
            name: formData.name,
            description: formData.description,
            type,
            ids: type === 'group' ? selectedGroups.map(g => g._id) : selectedUsers.map(u => u._id),
            resourceIds: selectedResources.map(resource => resource._id),
        });
        const res = editMode
            ? await fetch(`/api/policy/${currentPolicy._id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })
            : await fetch('/api/policy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        if (res.ok) toast.success(`Policy “${formData.name}” ${editMode ? 'saved' : 'created'}`);
        else toast.error('Could not save the policy. Check the details and try again.');
        closeModal();
    };

    const handleGroupSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        await submitPolicy('group');
    };

    const handleUserSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        await submitPolicy('user');
    };

    const handleDelete = async () => {
        const res = await fetch(`/api/policy/${currentPolicy._id}`, {
            method: 'DELETE',
        });
        if (res.ok) toast.success(`Policy “${formData.name}” deleted`);
        else toast.error('Could not delete the policy. Check your connection and try again.');
        setConfirmDelete(false);
        closeModal();
    };

    const deleteBtn = editMode && (
        <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="btn-destructive mr-auto"
        >
            Delete Policy
        </button>
    );

    const cancelBtn = (
        <button type="button" onClick={closeModal} className="btn-secondary">Cancel</button>
    );
    const backBtn = (
        <button type="button" onClick={handlePrevStep} className="btn-secondary">Back</button>
    );

    const footer = (
        <>
            {deleteBtn}
            {cancelBtn}
            {activeStep > 1 && backBtn}
            {activeStep < totalSteps ? (
                <button key="next" type="button" onClick={handleNextStep} className="btn-primary">Next</button>
            ) : (
                <button key="create" type="submit" form="policy-form" className="btn-primary">
                    {editMode ? 'Save Changes' : 'Create Policy'}
                </button>
            )}
        </>
    );

    const searchField = (placeholder: string) => (
        <input
            type="text"
            aria-label={placeholder}
            placeholder={placeholder}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            className="field mb-3"
        />
    );

    const listBox = 'max-h-40 space-y-1 overflow-y-auto rounded-lg border border-line p-2';
    const selectedRow = 'flex items-center justify-between rounded-lg bg-fill px-3 py-1.5';
    const removeBtn = (onClick: () => void, name: string) => (
        <button
            type="button"
            onClick={onClick}
            aria-label={`Remove ${name}`}
            title="Remove"
            className="btn-icon is-danger -mr-2 ml-2"
        >
            <CloseIcon size={14} />
        </button>
    );

    return (
        <>
            <Modal
                title={editMode ? 'Edit Policy' : 'New Policy'}
                onClose={closeModal}
                maxWidth="max-w-2xl"
                footer={footer}
            >
                <p className="mb-4 text-secondary text-ink-2" aria-live="polite">
                    Step {activeStep} of {totalSteps}: {STEPS[activeStep - 1]}
                </p>

                {activeStep === 1 && (
                    <div role="radiogroup" aria-label="Policy kind" className="seg mb-4">
                        {(['group', 'user'] as const).map((tab) => (
                            <button
                                key={tab}
                                type="button"
                                role="radio"
                                aria-checked={activeTab === tab}
                                onClick={() => {
                                    if (!editMode) {
                                        handleTabChange(tab);
                                    }
                                }}
                                disabled={editMode && activeTab !== tab}
                            >
                                {tab === 'group' ? 'Group Policy' : 'User Policy'}
                            </button>
                        ))}
                    </div>
                )}

                <form id="policy-form" className="flex flex-col pb-2" onSubmit={activeTab === 'group' ? handleGroupSubmit : handleUserSubmit}>
                    {activeStep === 1 && (
                        <div className="space-y-4">
                            <div>
                                <label htmlFor="name" className="label">Name</label>
                                <input
                                    type="text"
                                    name="name"
                                    id="name"
                                    onChange={handleChange}
                                    value={formData.name}
                                    className="field"
                                    placeholder="e.g. devs-can-reach-staging"
                                    autoFocus={!editMode}
                                    required
                                />
                            </div>
                            <div>
                                <label htmlFor="description" className="label">Description</label>
                                <input
                                    type="text"
                                    name="description"
                                    id="description"
                                    onChange={handleChange}
                                    value={formData.description}
                                    className="field"
                                    placeholder="What does this policy allow? (optional)"
                                />
                            </div>
                        </div>
                    )}

                    {activeStep === 2 && (
                        <div>
                            <p className="mb-2 text-sm text-ink">
                                Select the {activeTab === 'group' ? 'groups' : 'users'} this policy applies to.
                            </p>
                            {searchField(activeTab === 'group' ? 'Search groups' : 'Search users')}

                            {activeTab === 'group' && (
                                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                                    <div>
                                        <p className="label">Selected <span className="font-normal text-ink-2">{selectedGroups.length}</span></p>
                                        <ul className={listBox}>
                                            {updatedSelectedGroups.length === 0 && <li className="px-2 py-1 text-secondary text-ink-2">Nothing selected yet.</li>}
                                            {updatedSelectedGroups.map((group) => (
                                                <li key={group._id} className={selectedRow}>
                                                    <p className="min-w-0 truncate text-sm text-ink">{group.name}</p>
                                                    {removeBtn(() => handleGroupRemove(group._id), group.name)}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                    <div>
                                        <p className="label">Available</p>
                                        <ul className={listBox}>
                                            {updatedAvailableGroups.map((group) => (
                                                !selectedGroups.includes(group) && (
                                                    <li key={group._id}>
                                                        <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-fill">
                                                            <input
                                                                type="radio"
                                                                name="selectedGroup"
                                                                value={group._id}
                                                                onChange={() => handleGroupSelect(group._id)}
                                                                className="h-4 w-4 accent-accent"
                                                            />
                                                            <span className="min-w-0 truncate text-sm text-ink">{group.name}</span>
                                                        </label>
                                                    </li>
                                                )
                                            ))}
                                        </ul>
                                    </div>
                                </div>
                            )}

                            {activeTab === 'user' && (
                                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                                    <div>
                                        <p className="label">Selected <span className="font-normal text-ink-2">{selectedUsers.length}</span></p>
                                        <ul className={listBox}>
                                            {updatedSelectedUsers.length === 0 && <li className="px-2 py-1 text-secondary text-ink-2">Nothing selected yet.</li>}
                                            {updatedSelectedUsers.map((user) => (
                                                <li key={user._id} className={selectedRow}>
                                                    <div className="min-w-0">
                                                        <p className="truncate text-sm text-ink">{user.name}</p>
                                                        <p className="truncate text-secondary text-ink-2">{user.email}</p>
                                                    </div>
                                                    {removeBtn(() => handleUserRemove(user._id), user.name)}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                    <div>
                                        <p className="label">Available</p>
                                        <ul className={listBox}>
                                            {updatedAvailableUsers.map((user) => (
                                                !selectedUsers.includes(user) && (
                                                    <li key={user._id}>
                                                        <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-fill">
                                                            <input
                                                                type="radio"
                                                                name="selectedGroup"
                                                                value={user._id}
                                                                onChange={() => handleUserSelect(user._id)}
                                                                className="h-4 w-4 shrink-0 accent-accent"
                                                            />
                                                            <span className="min-w-0">
                                                                <span className="block truncate text-sm text-ink">{user.name}</span>
                                                                <span className="block truncate text-secondary text-ink-2">{user.email}</span>
                                                            </span>
                                                        </label>
                                                    </li>
                                                )
                                            ))}
                                        </ul>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {activeStep === 3 && (
                        <div>
                            <p className="mb-2 text-sm text-ink">Select the resources this policy grants access to.</p>
                            {searchField('Search resources')}

                            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                                <div>
                                    <p className="label">Selected <span className="font-normal text-ink-2">{selectedResources.length}</span></p>
                                    <ul className={listBox}>
                                        {updatedSelectedResources.length === 0 && <li className="px-2 py-1 text-secondary text-ink-2">Nothing selected yet.</li>}
                                        {updatedSelectedResources.map((resource) => (
                                            <li key={resource._id} className={selectedRow}>
                                                <div className="min-w-0">
                                                    <p className="truncate text-sm text-ink">{resource.name}</p>
                                                    <p className="mono truncate text-secondary text-ink-2">{resource.address}</p>
                                                </div>
                                                {removeBtn(() => handleResourceRemove(resource._id), resource.name)}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                                <div>
                                    <p className="label">Available</p>
                                    <ul className={listBox}>
                                        {updatedAvailableResources.map((resource) => (
                                            !selectedResources.includes(resource) && (
                                                <li key={resource._id}>
                                                    <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-fill">
                                                        <input
                                                            type="radio"
                                                            name="selectedResource"
                                                            value={resource._id}
                                                            onChange={() => handleResourceSelect(resource._id)}
                                                            className="h-4 w-4 shrink-0 accent-accent"
                                                        />
                                                        <span className="min-w-0">
                                                            <span className="block truncate text-sm text-ink">{resource.name}</span>
                                                            <span className="mono block truncate text-secondary text-ink-2">{resource.address}</span>
                                                        </span>
                                                    </label>
                                                </li>
                                            )
                                        ))}
                                    </ul>
                                </div>
                            </div>
                        </div>
                    )}
                </form>
            </Modal>

            {confirmDelete && (
                <ConfirmDialog
                    title="Delete Policy?"
                    body={`“${formData.name}” will stop granting access immediately. This cannot be undone.`}
                    confirmLabel="Delete Policy"
                    danger
                    onConfirm={handleDelete}
                    onCancel={() => setConfirmDelete(false)}
                />
            )}
        </>
    );
}
