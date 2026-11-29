"use client";
import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Network as NetworkType } from "@/types/network";
import { Connector as ConnectorType } from '@/types/connector';
import Connector from '@/components/Connector/Connector';
import ConnectorFormModal from '@/components/Connectorform/Connectorform';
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
  const [connector, setConnector] = useState<ConnectorType[]>([]);
  const [loaded, setLoaded] = useState(false);

  async function getData() {
    const res = await fetch('/api/network');
    const data = await res.json();
    setNetworks(data.networks || []);

    const res2 = await fetch('/api/connector');
    const data2 = await res2.json();
    setConnector(data2.connectors || []);
    setLoaded(true);
  }

  useEffect(() => {
    getData();
  }, []);

  useLiveUpdates(['connectors', 'networks'], getData);

  const [searchTerm, setSearchTerm] = useState<string>('');

  // Live filter — no search button needed.
  const visibleConnectors = searchTerm.trim()
    ? connector.filter((c) => c.name.toLowerCase().includes(searchTerm.trim().toLowerCase()))
    : connector;

  const onlineCount = connector.filter((c) => c.status).length;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [values, setValues] = useState({} as ConnectorType); // values to be edited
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

  // Command-palette entry point: /connectors?new=1 opens the create modal once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') {
      setIsModalOpen(true);
      router.replace('/connectors');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <PageHeader
        title="Connectors"
        eyebrow="Network"
        art="connector"
        count={loaded ? connector.length : undefined}
        stats={[
          { label: 'enabled', value: onlineCount },
          { label: 'disabled', value: connector.length - onlineCount },
        ]}
        subtitle="The gateways that bridge your networks into the mesh."
        actions={
          <button
            type="button"
            className="btn-primary btn-lg"
            onClick={openModal}
            disabled={!privilegeCheck()}
          >
            <PlusIcon /> New Connector
          </button>
        }
      />

      {isModalOpen && <ConnectorFormModal closeModal={closeModal} />}
      {isEditModalOpen && <ConnectorFormModal closeModal={closeEditModal} initialValues={values} />}

      <div className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchField value={searchTerm} onChange={setSearchTerm} placeholder="Search by name" label="Search connectors" />
          <p className="text-secondary text-ink-2">{onlineCount} enabled · {connector.length} total</p>
        </div>

        {!loaded ? (
          <ListSkeleton />
        ) : visibleConnectors.length > 0 ? (
          <div className="stagger">
            {networks.map((network, index) => {
              const networkConnector = visibleConnectors.filter(c => c.networkId === network._id);
              if (networkConnector.length === 0) return null;
              return (
                <Connector
                  key={index}
                  row={index}
                  network={network}
                  connector={networkConnector}
                  setIsEditModalOpen={setIsEditModalOpen}
                  setValues={setValues}
                />
              );
            })}
          </div>
        ) : connector.length === 0 ? (
          <EmptyState
            bare
            variant="connectors"
            title="No connectors yet"
            hint="Deploy a connector inside a network to get a ready-to-run command."
            action={
              privilegeCheck() ? (
                <button type="button" onClick={openModal} className="btn-primary"><PlusIcon /> New Connector</button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            bare
            variant="search"
            title={`No connectors match “${searchTerm}”`}
            hint="Try a shorter part of the connector's name."
          />
        )}
      </div>
    </div>
  );
}
