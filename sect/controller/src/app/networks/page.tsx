"use client";

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Network as NetworkType } from "@/types/network";
import { Connector as ConnectorType } from "@/types/connector";
import Network from "@/components/Networks/network";
import NetworkFormModal from "@/components/Networkform/Networkform";
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import useLiveUpdates from '@/hooks/useLiveUpdates';
import PageHeader from '@/components/ui/PageHeader';
import EmptyState from '@/components/ui/EmptyState';
import SearchField from '@/components/ui/SearchField';
import ListSkeleton from '@/components/ui/ListSkeleton';
import { EditIcon, PlusIcon } from '@/components/icons/Icons';

export default function Dashboard() {
  const { data: session } = useSession();
  const router = useRouter();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  const [networks, setNetworks] = useState<NetworkType[]>([]);
  const [loaded, setLoaded] = useState(false);

  const getNetworks = async () => {
    const response = await fetch(`/api/network`);
    const data = await response.json();
    setNetworks(data.networks || []);
    setLoaded(true);
  };
  const getConnectors = async () => {
    const response = await fetch(`/api/connector`);
    const data = await response.json();
    setConnectors(data.connectors || []);
  };
  useEffect(() => {
    getNetworks();
    getConnectors();
  }, []);

  useLiveUpdates(['networks', 'connectors'], (collection) => {
    if (collection === 'networks') getNetworks();
    else getConnectors();
  });

  const [connectors, setConnectors] = useState<ConnectorType[]>([]);

  const numberOfNetworks = networks.length;
  const numberOfConnectors = connectors.length;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [values, setValues] = useState({} as NetworkType); // values to be edited
  const [displayMode, setDisplayMode] = useState('card'); // 'card' or 'table'

  const toggleDisplayMode = () => {
    setDisplayMode((prevMode) => (prevMode === 'card' ? 'table' : 'card'));
  };

  const openModal = () => {
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    getNetworks();
    getConnectors();
  };

  const openEditModal = () => {
    setIsEditModalOpen(true);
  };

  const closeEditModal = () => {
    setIsEditModalOpen(false);
    getNetworks();
    getConnectors();
  };
  const [searchTerm, setSearchTerm] = useState('');
  const filteredNetworks = networks.filter(
    (network) =>
      network.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      network.location.toLowerCase().includes(searchTerm.toLowerCase())
  );

  // Command-palette entry point: /networks?new=1 opens the create modal once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') {
      setIsModalOpen(true);
      router.replace('/networks');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <PageHeader
        title="Networks"
        eyebrow="Network"
        art="network"
        count={loaded ? numberOfNetworks : undefined}
        stats={[
          { label: numberOfNetworks === 1 ? 'network' : 'networks', value: numberOfNetworks },
          { label: numberOfConnectors === 1 ? 'connector' : 'connectors', value: numberOfConnectors },
        ]}
        subtitle="The remote networks your connectors bridge into."
        actions={
          <>
            <button type="button" className="btn-secondary btn-lg" onClick={toggleDisplayMode}>
              {displayMode === 'card' ? 'Table View' : 'Card View'}
            </button>
            <button
              type="button"
              className="btn-primary btn-lg"
              onClick={openModal}
              disabled={!privilegeCheck()}
            >
              <PlusIcon /> New Network
            </button>
          </>
        }
      />

      {isModalOpen && <NetworkFormModal closeModal={closeModal} />}
      {isEditModalOpen && <NetworkFormModal closeModal={closeEditModal} initialValues={values} />}

      <div className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchField value={searchTerm} onChange={setSearchTerm} placeholder="Search by name or location" label="Search networks" />
          <p className="text-secondary text-ink-2">
            {numberOfNetworks} {numberOfNetworks === 1 ? 'network' : 'networks'} · {numberOfConnectors} {numberOfConnectors === 1 ? 'connector' : 'connectors'}
          </p>
        </div>

        {!loaded ? (
          <ListSkeleton />
        ) : filteredNetworks.length > 0 ? (
          displayMode === 'card' ? (
            <div className="stagger grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 lg:grid-cols-3">
              {filteredNetworks.map((network, index) => (
                <Network
                  key={index}
                  network={network}
                  numberOfConnectors={(connectors.filter(connector => connector.networkId === network._id)).length}
                  setIsEditModalOpen={setIsEditModalOpen}
                  setValues={setValues}
                />
              ))}
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Connectors</th>
                  <th>Location</th>
                  <th className="actions"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {filteredNetworks.map((network, index) => {
                  const count = connectors.filter(
                    (connector) => connector.networkId === network._id
                  ).length;

                  return (
                    <tr key={index}>
                      <td data-label="Name" className="font-medium">{network.name}</td>
                      <td data-label="Connectors">{count}</td>
                      <td data-label="Location"><span className="tag">{network.location}</span></td>
                      <td className="actions">
                        <button
                          type="button"
                          className="btn-icon"
                          aria-label={`Edit ${network.name}`}
                          title="Edit"
                          onClick={() => {
                            setValues(network);
                            openEditModal();
                          }}
                          disabled={!privilegeCheck()}
                        >
                          <EditIcon />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )
        ) : networks.length === 0 ? (
          <EmptyState
            bare
            variant="networks"
            title="No networks yet"
            hint="Create a network, then deploy a connector inside it."
            action={
              privilegeCheck() ? (
                <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New Network</button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            bare
            variant="search"
            title={`No networks match “${searchTerm}”`}
            hint="Search checks both the name and the location."
          />
        )}
      </div>
    </div>
  );
}
