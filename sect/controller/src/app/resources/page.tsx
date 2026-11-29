"use client";
import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Network as NetworkType } from "@/types/network";
import { Resource as ResourceType } from '@/types/resource';
import Resource from '@/components/Resources/resource';
import ResourceFormModal from '@/components/Resourceform/resourceform';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import useLiveUpdates from '@/hooks/useLiveUpdates';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import SearchField from '@/components/ui/SearchField';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { PlusIcon } from '@/components/icons/Icons';

export default function Content() {
  const { data: session } = useSession();
  const router = useRouter();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  const [networks, setNetworks] = useState<NetworkType[]>([]);
  const [resources, setResources] = useState<ResourceType[]>([]);
  const [loaded, setLoaded] = useState(false);

  async function getData() {
    const res = await fetch('/api/network');
    const data = await res.json();
    setNetworks(data.networks || []);

    const res2 = await fetch('/api/resource');
    const data2 = await res2.json();
    setResources(data2.resources || []);
    setLoaded(true);
  }

  useEffect(() => {
    getData();
  }, []);

  useLiveUpdates(['resources', 'networks'], getData);

  const [searchTerm, setSearchTerm] = useState<string>('');

  // Live filter on name, address, or alias — no search button needed.
  const visibleResources = searchTerm.trim()
    ? resources.filter((r) => {
        const term = searchTerm.trim().toLowerCase();
        return r.name.toLowerCase().includes(term)
          || r.address.toLowerCase().includes(term)
          || r.alias?.toLowerCase().includes(term);
      })
    : resources;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [values, setValues] = useState({} as ResourceType); // values to be edited
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);

  const closeEditModal = () => {
    setIsEditModalOpen(false);
    getData();
  };

  const openModal = () => {
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    getData();
  };

  // Command-palette entry point: /resources?new=1 opens the create modal once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') {
      setIsModalOpen(true);
      router.replace('/resources');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <PageHeader
        title="Resources"
        eyebrow="Network"
        art="resource"
        count={loaded ? resources.length : undefined}
        stats={[
          { label: networks.length === 1 ? 'network' : 'networks', value: networks.length },
          { label: resources.length === 1 ? 'resource' : 'resources', value: resources.length },
        ]}
        subtitle="What connectors expose to the mesh, protocol by protocol."
        actions={
          <button
            type="button"
            className="btn-primary btn-lg"
            onClick={openModal}
            disabled={!privilegeCheck()}
          >
            <PlusIcon /> New Resource
          </button>
        }
      />

      {isModalOpen && <ResourceFormModal closeModal={closeModal} />}
      {isEditModalOpen && <ResourceFormModal closeModal={closeEditModal} initialValues={values} />}

      <div className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchField value={searchTerm} onChange={setSearchTerm} placeholder="Search by name, address or alias" label="Search resources" />
          <p className="text-secondary text-ink-2">
            {networks.length} {networks.length === 1 ? 'network' : 'networks'} · {resources.length} {resources.length === 1 ? 'resource' : 'resources'}
          </p>
        </div>

        {!loaded ? (
          <ListSkeleton />
        ) : visibleResources.length > 0 ? (
          <div>
            {networks.map((network, index) => {
              const networkResources = visibleResources.filter(resource => resource.networkId === network._id);
              if (networkResources.length === 0) return null;
              return (
                <Resource
                  key={index}
                  row={index}
                  network={network}
                  resource={networkResources}
                  setIsEditModalOpen={setIsEditModalOpen}
                  setValues={setValues}
                />
              );
            })}
          </div>
        ) : resources.length === 0 ? (
          <EmptyState
            bare
            variant="resources"
            title="No resources yet"
            hint="Add an IP, subnet or FQDN and choose which protocols it allows."
            action={
              privilegeCheck() ? (
                <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New Resource</button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            bare
            variant="search"
            title={`No resources match “${searchTerm}”`}
            hint="Search checks names, addresses and aliases."
          />
        )}
      </div>
    </div>
  );
}
