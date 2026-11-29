"use client";
import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { User as UserType } from '@/types/user';
import { Group as GroupType } from '@/types/group';
import { Policy as PolicyType } from '@/types/policy';
import { Resource as ResourceType } from '@/types/resource';
import PolicyModal from '@/components/PolicyForm/policyform';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import SearchField from '@/components/ui/SearchField';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { ChevronRightIcon, PlusIcon } from '@/components/icons/Icons';

export default function Content() {
    const { data: session } = useSession();
    const router = useRouter();
    const role = session?.user.role;

    const privilegeCheck = () => {
        if (!role) return false;
        return clientSideEditAccess(role);
    }

    const [userPolicies, setUserPolicies] = useState<PolicyType[]>([]);
    const [groupPolicies, setGroupPolicies] = useState<PolicyType[]>([]);
    const [users, setUsers] = useState<UserType[]>([]);
    const [groups, setGroups] = useState<GroupType[]>([]);
    const [Resources, setResources] = useState<ResourceType[]>([]);
    const [loaded, setLoaded] = useState(false);

    const fetchUsers = async () => {
        const res = await fetch('/api/user');
        const data = await res.json();
        setUsers(data.users || []);
    }

    const fetchGroups = async () => {
        const res = await fetch('/api/group');
        const data = await res.json();
        setGroups(data.groups || []);
    }

    const fetchPolicies = async () => {
        const res = await fetch('/api/policy');
        const data = await res.json();
        const policies: PolicyType[] = data.policies || [];

        const _userPolicies = policies.filter((policy: PolicyType) => policy.type === 'user');
        setUserPolicies(_userPolicies);

        const _groupPolicies = policies.filter((policy: PolicyType) => policy.type === 'group');
        setGroupPolicies(_groupPolicies);
        setLoaded(true);
    }

    const fetchResources = async () => {
        const res = await fetch('/api/resource');
        const data = await res.json();
        setResources(data.resources || []);
    }

    const [selectedSection, setSelectedSection] = useState<'user' | 'group'>('user');

    useEffect(() => {
        fetchPolicies();
        fetchUsers();
        fetchGroups();
        fetchResources();
    }, []);

    const [gpSearchQuery, setgpSearchQuery] = useState('');
    const filteredGroupPolicies = groupPolicies.filter((policy) =>
        policy.name.toLowerCase().includes(gpSearchQuery.toLowerCase()) ||
        policy.ids.some(id => {
            const group = groups.find(group => group._id === id);
            return group && group.name.toLowerCase().includes(gpSearchQuery.toLowerCase());
        }) ||
        policy.resourceIds.some(id => {
            const resource = Resources.find(resource => resource._id === id);
            return resource &&
                (resource.name.toLowerCase().includes(gpSearchQuery.toLowerCase()) ||
                    resource.address.toLowerCase().includes(gpSearchQuery.toLowerCase()));
        })
    );

    const [upSearchQuerry, setupSearchQuerry] = useState('');
    const filteredUserPolicies = userPolicies.filter((userPolicy) =>
        userPolicy.name.toLowerCase().includes(upSearchQuerry.toLowerCase()) ||
        userPolicy.ids.some(id => users.find(user => user._id === id && (user.name.toLowerCase().includes(upSearchQuerry.toLowerCase()) || user.email.toLowerCase().includes(upSearchQuerry.toLowerCase())))) ||
        userPolicy.resourceIds.some(id => Resources.find(resource => resource._id === id && (resource.name.toLowerCase().includes(upSearchQuerry.toLowerCase()) || resource.address.toLowerCase().includes(upSearchQuerry.toLowerCase()))))
    );

    const [expandedPolicy, setExpandedPolicy] = useState<string | null>(null);
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [isEditModalOpen, setIsEditModalOpen] = useState(false);

    const openModal = () => {
        setIsModalOpen(true);
    };
    const closeModal = () => {
        setIsModalOpen(false);

        fetchUsers();
        fetchGroups();
        fetchPolicies();
        fetchResources();
    };
    const openEditModal = () => {
        setIsEditModalOpen(true);
    };
    const closeEditModal = () => {
        setIsEditModalOpen(false);

        fetchUsers();
        fetchGroups();
        fetchPolicies();
        fetchResources();
    };

    // Command-palette entry point: /policies?new=1 opens the create modal once.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        if (params.get('new') === '1') {
            setIsModalOpen(true);
            router.replace('/policies');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const searchQuery = selectedSection === 'group' ? gpSearchQuery : upSearchQuerry;
    const visiblePolicies = selectedSection === 'group' ? filteredGroupPolicies : filteredUserPolicies;
    const allPolicies = selectedSection === 'group' ? groupPolicies : userPolicies;

    const renderPolicyRow = (policy: PolicyType) => {
        const expanded = expandedPolicy === policy._id;
        const subjects = policy.type === 'group'
            ? policy.ids.map((id) => groups.find((g) => g._id === id)).filter(Boolean) as GroupType[]
            : policy.ids.map((id) => users.find((u) => u._id === id)).filter(Boolean) as UserType[];
        const policyResources = policy.resourceIds
            .map((id) => Resources.find((r) => r._id === id))
            .filter(Boolean) as ResourceType[];

        return (
            <li key={policy._id}>
                <button
                    type="button"
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-fill"
                    onClick={() => setExpandedPolicy((prev) => (prev === policy._id ? null : policy._id))}
                    aria-expanded={expanded}
                >
                    <ChevronRightIcon className={`shrink-0 text-ink-2 transition-transform ${expanded ? 'rotate-90' : ''}`} />
                    <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                            <span className="truncate font-medium text-ink">{policy.name}</span>
                            <span className="tag shrink-0 capitalize">{policy.type}</span>
                        </span>
                        <span className="block truncate text-secondary text-ink-2">
                            {policy.description || 'No description'}
                        </span>
                        <span className="block text-secondary text-ink-2">
                            {policy.ids.length} {policy.type === 'group' ? (policy.ids.length === 1 ? 'group' : 'groups') : (policy.ids.length === 1 ? 'user' : 'users')}
                            {' · '}
                            {policy.resourceIds.length} {policy.resourceIds.length === 1 ? 'resource' : 'resources'}
                        </span>
                    </span>
                </button>

                {expanded && (
                    <div className="border-t border-line bg-fill px-4 py-3">
                        <p className="section-label mb-2">
                            {policy.type === 'group' ? 'Groups' : 'Users'}
                        </p>
                        <ul className="mb-4 space-y-1">
                            {subjects.length === 0 && <li className="text-secondary text-ink-2">None attached.</li>}
                            {policy.type === 'group'
                                ? (subjects as GroupType[]).map((group) => (
                                    <li key={group._id} className="rounded-lg bg-card px-3 py-2 text-sm font-medium text-ink">
                                        {group.name}
                                    </li>
                                ))
                                : (subjects as UserType[]).map((user) => (
                                    <li key={user._id} className="flex items-center gap-3 rounded-lg bg-card px-3 py-2">
                                        {user.image ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img src={user.image} alt="" className="h-8 w-8 rounded-full object-cover" />
                                        ) : (
                                            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-sm font-medium text-ink" aria-hidden="true">
                                                {user.email[0].toUpperCase()}
                                            </span>
                                        )}
                                        <span className="min-w-0">
                                            <span className="block truncate text-sm font-medium text-ink">{user.name}</span>
                                            <span className="block truncate text-secondary text-ink-2">{user.email}</span>
                                        </span>
                                    </li>
                                ))}
                        </ul>

                        <p className="section-label mb-2">Resources</p>
                        <ul className="space-y-1">
                            {policyResources.length === 0 && <li className="text-secondary text-ink-2">None attached.</li>}
                            {policyResources.map((resource) => (
                                <li key={resource._id} className="flex items-center justify-between gap-3 rounded-lg bg-card px-3 py-2">
                                    <span className="min-w-0">
                                        <span className="block truncate text-sm font-medium text-ink">{resource.name}</span>
                                        <span className="mono block truncate text-secondary text-ink-2">{resource.address}</span>
                                    </span>
                                    {resource.alias && <span className="tag shrink-0">{resource.alias}</span>}
                                </li>
                            ))}
                        </ul>

                        <div className="mt-4 flex justify-end">
                            <button
                                type="button"
                                className="btn-secondary"
                                disabled={!privilegeCheck()}
                                onClick={openEditModal}
                            >
                                Edit Policy
                            </button>
                            {isEditModalOpen && <PolicyModal closeModal={closeEditModal} editMode={true} currentPolicy={policy} />}
                        </div>
                    </div>
                )}
            </li>
        );
    };

    return (
        <div>
            <PageHeader
                title="Policies"
                eyebrow="Access"
                art="policy"
                count={loaded ? userPolicies.length + groupPolicies.length : undefined}
                stats={[
                    { label: userPolicies.length === 1 ? 'user policy' : 'user policies', value: userPolicies.length },
                    { label: groupPolicies.length === 1 ? 'group policy' : 'group policies', value: groupPolicies.length },
                ]}
                subtitle="Who is allowed to reach what, per user or per group."
                actions={
                    <button
                        type="button"
                        className="btn-primary btn-lg"
                        disabled={!privilegeCheck()}
                        onClick={openModal}
                    >
                        <PlusIcon /> New Policy
                    </button>
                }
            />

            {isModalOpen && <PolicyModal closeModal={closeModal} />}

            <div className="card overflow-hidden">
                <div className="flex flex-col gap-3 border-b border-line p-3 lg:flex-row lg:items-center lg:justify-between">
                    <div role="tablist" aria-label="Policy type" className="seg self-start">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={selectedSection === 'user'}
                            onClick={() => setSelectedSection('user')}
                        >
                            User Policies <span className="ml-1 text-ink-2">{userPolicies.length}</span>
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={selectedSection === 'group'}
                            onClick={() => setSelectedSection('group')}
                        >
                            Group Policies <span className="ml-1 text-ink-2">{groupPolicies.length}</span>
                        </button>
                    </div>

                    <SearchField
                        value={searchQuery}
                        onChange={(inputValue) => {
                            if (selectedSection === "group") {
                                setgpSearchQuery(inputValue);
                            } else {
                                setupSearchQuerry(inputValue);
                            }
                        }}
                        placeholder={`Search ${selectedSection} policies`}
                        label={`Search ${selectedSection} policies`}
                    />
                </div>

                <div role="tabpanel">
                    {!loaded ? (
                        <ListSkeleton />
                    ) : visiblePolicies.length > 0 ? (
                        <ul className="stagger divide-y divide-line">
                            {visiblePolicies.map(renderPolicyRow)}
                        </ul>
                    ) : allPolicies.length === 0 ? (
                        <EmptyState
                            bare
                            variant="policies"
                            title={`No ${selectedSection} policies yet`}
                            hint="Nothing is reachable until a policy allows it."
                            action={
                                privilegeCheck() ? (
                                    <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New Policy</button>
                                ) : undefined
                            }
                        />
                    ) : (
                        <EmptyState
                            bare
                            variant="search"
                            title={`No ${selectedSection} policies match “${searchQuery}”`}
                            hint="Search also checks attached names, emails and resource addresses."
                        />
                    )}
                </div>
            </div>
        </div>
    );
}
