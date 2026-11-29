import { Network as NetworkType } from '@/types/network';
import { Connector as ConnectorType } from '@/types/connector';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import StatusDot from '@/components/ui/StatusDot';
import { EditIcon } from '@/components/icons/Icons';

/** One network's connectors: a labelled group of rows inside the page card. */
export default function Connector({ row, network, connector, setIsEditModalOpen, setValues }: { row: number, network: NetworkType, connector: ConnectorType[], setIsEditModalOpen: (value: boolean) => void, setValues: (value: ConnectorType) => void }) {
  const { data: session } = useSession();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  return (
    <section aria-label={`Connectors in ${network.name}`} className="border-b border-line last:border-b-0">
      <div className="flex items-center gap-2 border-b border-line bg-fill px-4 py-2">
        <h2 className="min-w-0 truncate text-secondary font-medium text-ink">{network.name}</h2>
        <span className="tag shrink-0">{network.location}</span>
      </div>
      <ul className="divide-y divide-line">
        {connector.map((singleConnector, conIndex) => (
          <li key={conIndex} className="flex items-center gap-3 px-4 py-2 hover:bg-fill">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-ink">{singleConnector.name}</p>
              <p className="mono truncate text-secondary text-ink-2">{singleConnector.ip || 'No IP assigned'}</p>
            </div>
            <StatusDot ok={!!singleConnector.status} label={singleConnector.status ? 'Enabled' : 'Disabled'} />
            <button
              type="button"
              className="btn-icon"
              aria-label={`Edit ${singleConnector.name}`}
              title="Edit"
              onClick={() => {
                setValues(singleConnector);
                setIsEditModalOpen(true);
              }}
              disabled={!privilegeCheck()}
            >
              <EditIcon />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
