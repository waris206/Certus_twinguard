import { useState, useEffect } from 'react';
import { Resource as ResourceType } from '@/types/resource';
import { Network as NetworkType } from '@/types/network';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';

export default function ResourceFormModal({ closeModal, initialValues }: { closeModal: () => void, initialValues?: ResourceType }) {
  const toast = useToast();
  const editMode = Boolean(initialValues);

  const [formData, setFormData] = useState<ResourceType>({
    _id: initialValues?._id || '',
    name: initialValues?.name || '',
    address: initialValues?.address || '',
    alias: initialValues?.alias || '',
    networkId: initialValues?.networkId || '',
    tcpStatus: initialValues?.tcpStatus || 'blocked',
    udpStatus: initialValues?.udpStatus || 'blocked',
    icmpStatus: initialValues?.icmpStatus || 'blocked',
    tcpPorts: initialValues?.tcpPorts || [],
    udpPorts: initialValues?.udpPorts || [],
    hold: initialValues?.hold ?? false,
  });

  const [networks, setNetworks] = useState<NetworkType[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    async function getData() {
      const res = await fetch('/api/network');
      const _networks = await res.json();

      const res2 = await fetch('/api/connector');
      const _connectors = await res2.json();

      // Only networks that already have a connector can host resources.
      const _filteredNetworks: NetworkType[] = [];

      if (_networks.networks && _connectors.connectors) {
        _connectors.connectors.forEach((connector: any) => {
          const network = _networks.networks.find((network: any) => network._id === connector.networkId);
          if (network && !_filteredNetworks.includes(network)) {
            _filteredNetworks.push(network);
          }
        });
      }

      setNetworks(_filteredNetworks);
      if (!editMode)
        setFormData((prevData) => ({ ...prevData, networkId: _filteredNetworks[0]?._id || '' }));
    }
    getData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const response = await fetch(`/api/resource`, {
      method: editMode ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData),
    });
    if (response.ok) toast.success(`Resource “${formData.name}” ${editMode ? 'saved' : 'created'}`);
    else toast.error('Could not save the resource. Check the details and try again.');
    closeModal();
  };

  const handleDelete = async () => {
    const response = await fetch(`/api/resource`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _id: formData._id }),
    });
    if (response.ok) toast.success(`Resource “${formData.name}” deleted`);
    else toast.error('Could not delete the resource. Check your connection and try again.');
    setConfirmDelete(false);
    closeModal();
  };

  return (
    <>
      <Modal
        title={editMode ? 'Edit Resource' : 'New Resource'}
        onClose={closeModal}
        maxWidth="max-w-2xl"
        footer={
          <>
            {editMode && (
              <button type="button" className="btn-destructive mr-auto" onClick={() => setConfirmDelete(true)}>
                Delete Resource
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
            <button type="submit" form="resource-form" className="btn-primary">
              {editMode ? 'Save Changes' : 'Create Resource'}
            </button>
          </>
        }
      >
        <form id="resource-form" onSubmit={handleSubmit} className="pb-2">
          <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="name" className="label">Name</label>
              <input
                type="text" name="name" id="name"
                value={formData.name} onChange={handleChange}
                className="field" placeholder="e.g. internal-wiki" autoFocus={!editMode} required
              />
            </div>
            <div>
              <label htmlFor="address" className="label">Address</label>
              <input
                type="text" name="address" id="address"
                value={formData.address} onChange={handleChange}
                className="field mono" placeholder="IP, subnet or FQDN" required
              />
            </div>
            <div>
              <label htmlFor="alias" className="label">Alias</label>
              <input
                type="text" name="alias" id="alias"
                value={formData.alias} onChange={handleChange}
                className="field" placeholder="Friendly name (optional)"
              />
            </div>
            <div>
              <label htmlFor="networkId" className="label">Network</label>
              <select
                name="networkId" id="networkId"
                value={formData.networkId} onChange={handleChange}
                className="field" required disabled={editMode}
              >
                {networks.map((network, index) => (
                  <option value={network._id} key={index}>{network.name} ({network.location})</option>
                ))}
              </select>
            </div>
          </div>

          <fieldset className="grid grid-cols-1 gap-4 rounded-lg border border-line p-4 sm:grid-cols-2">
            <legend className="section-label px-1">Protocol access</legend>
            <div>
              <label htmlFor="tcpStatus" className="label">TCP</label>
              <select
                name="tcpStatus" id="tcpStatus"
                value={formData.tcpStatus} onChange={handleChange}
                className="field" required
              >
                <option value="allowed">Allow all</option>
                <option value="blocked">Block</option>
                <option value="custom">Custom ports</option>
              </select>
            </div>
            <div>
              <label htmlFor="tcpPorts" className="label">TCP ports</label>
              <input
                type="text" name="tcpPorts" id="tcpPorts"
                value={formData.tcpPorts.join(',')}
                onChange={(e) => {
                  const ports = e.target.value.split(',').map(port => port.trim());
                  setFormData((prevData) => ({ ...prevData, tcpPorts: ports }));
                }}
                className="field mono"
                placeholder="80, 443, 8080"
                disabled={formData.tcpStatus !== 'custom'}
              />
            </div>
            <div>
              <label htmlFor="udpStatus" className="label">UDP</label>
              <select
                name="udpStatus" id="udpStatus"
                value={formData.udpStatus} onChange={handleChange}
                className="field" required
              >
                <option value="allowed">Allow all</option>
                <option value="blocked">Block</option>
                <option value="custom">Custom ports</option>
              </select>
            </div>
            <div>
              <label htmlFor="udpPorts" className="label">UDP ports</label>
              <input
                type="text" name="udpPorts" id="udpPorts"
                value={formData.udpPorts.join(',')}
                onChange={(e) => {
                  const ports = e.target.value.split(',').map(port => port.trim());
                  setFormData((prevData) => ({ ...prevData, udpPorts: ports }));
                }}
                className="field mono"
                placeholder="53, 123"
                disabled={formData.udpStatus !== 'custom'}
              />
            </div>
            <div>
              <label htmlFor="icmpStatus" className="label">ICMP</label>
              <select
                name="icmpStatus" id="icmpStatus"
                value={formData.icmpStatus} onChange={handleChange}
                className="field" required
              >
                <option value="allowed">Allow</option>
                <option value="blocked">Block</option>
              </select>
            </div>
            <div>
              <label htmlFor="hold" className="label">
                <input
                  type="checkbox" name="hold" id="hold"
                  checked={formData.hold}
                  onChange={(e) => setFormData((prevData) => ({ ...prevData, hold: e.target.checked }))}
                />{' '}
                High criticality: hold each request until the trust engine decides
              </label>
            </div>
          </fieldset>
        </form>
      </Modal>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete Resource?"
          body={`“${formData.name}” (${formData.address}) will no longer be reachable through the mesh, and policies that point at it will stop matching.`}
          confirmLabel="Delete Resource"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
