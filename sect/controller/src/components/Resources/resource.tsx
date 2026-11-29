import { Network as NetworkType } from '@/types/network';
import { Resource as ResourceType } from '@/types/resource';
import { useSession } from 'next-auth/react';
import { clientSideEditAccess } from '@/utils/userEditAccess';
import { EditIcon } from '@/components/icons/Icons';

/** Dot plus words: allowed and custom are green, blocked is a hollow dot. Custom shows the real ports ("TCP 8000"). */
function Protocol({ label, status, ports }: { label: string; status: string; ports?: string[] }) {
  const s = status.toLowerCase();
  const allowed = s.startsWith('allow');
  const custom = s === 'custom';
  const listed = (ports || []).map((p) => p.trim()).filter(Boolean).join(', ');
  const word = allowed ? 'Allowed' : custom ? (listed || 'Custom') : 'Blocked';
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={`status-dot ${allowed || custom ? 'status-dot-ok' : 'status-dot-idle'}`} aria-hidden="true" />
      <span className="text-ink">{label}</span>
      <span className="text-ink-2">{word}</span>
    </span>
  );
}

/** One network's resources: a labelled table inside the page card. */
export default function Resource({ row, network, resource, setIsEditModalOpen, setValues }: { row: number, network: NetworkType, resource: ResourceType[], setIsEditModalOpen: (value: boolean) => void, setValues: (value: ResourceType) => void }) {
  const { data: session } = useSession();
  const role = session?.user.role;

  const privilegeCheck = () => {
    if (!role) return false;
    return clientSideEditAccess(role);
  }

  return (
    <section aria-label={`Resources in ${network.name}`} className="border-b border-line last:border-b-0">
      <div className="flex items-center gap-2 border-b border-line bg-fill px-4 py-2">
        <h2 className="min-w-0 truncate text-secondary font-medium text-ink">{network.name}</h2>
        <span className="tag shrink-0">{network.location}</span>
        <span className="ml-auto shrink-0 text-secondary text-ink-2">
          {resource.length} {resource.length === 1 ? 'resource' : 'resources'}
        </span>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Address</th>
            <th>Alias</th>
            <th>Protocols</th>
            <th className="actions"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {resource.map((singleResource, resIndex) => (
            <tr key={resIndex}>
              <td data-label="Name" className="font-medium">{singleResource.name}</td>
              <td data-label="Address" className="mono">{singleResource.address}</td>
              <td data-label="Alias" className="text-ink-2">{singleResource.alias || '—'}</td>
              <td data-label="Protocols">
                <span className="flex flex-wrap justify-end gap-x-4 gap-y-1 text-secondary sm:justify-start">
                  <Protocol label="TCP" status={singleResource.tcpStatus} ports={singleResource.tcpPorts} />
                  <Protocol label="UDP" status={singleResource.udpStatus} ports={singleResource.udpPorts} />
                  <Protocol label="ICMP" status={singleResource.icmpStatus} />
                </span>
              </td>
              <td className="actions">
                <button
                  type="button"
                  className="btn-icon"
                  aria-label={`Edit ${singleResource.name}`}
                  title="Edit"
                  onClick={() => {
                    setValues(singleResource);
                    setIsEditModalOpen(true);
                  }}
                  disabled={!privilegeCheck()}
                >
                  <EditIcon />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
