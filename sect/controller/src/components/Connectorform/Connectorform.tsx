import { useState, useEffect } from 'react';
import { Connector as ConnectorType } from '@/types/connector';
import { Network as NetworkType } from '@/types/network';
import { Resource as ResourceType } from '@/types/resource';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { CheckIcon } from '@/components/icons/Icons';

export default function ConnectorFormModal({ closeModal, initialValues }: { closeModal: () => void, initialValues?: ConnectorType }) {
  const toast = useToast();
  const editMode = Boolean(initialValues);
  const [activeStep, setActiveStep] = useState(1);
  const handleNextStep = () => {
    if (activeStep < 2) {
      setActiveStep(activeStep + 1);
    }
  }
  const [formData, setFormData] = useState<ConnectorType>({
    _id: initialValues?._id || '',
    name: initialValues?.name || '',
    accessToken: initialValues?.accessToken || '',
    refreshToken: initialValues?.refreshToken || '',
    networkId: initialValues?.networkId || '',
    // A new connector starts enabled: clients never get routed through a disabled one.
    status: initialValues ? Boolean(initialValues.status) : true,
    ip: initialValues?.ip || '',
  });

  const [connectorStatus, setConnectorStatus] = useState(formData.status ? 'en' : 'dis');
  const [dockerCommand, setDockerCommand] = useState<string>('');

  const [networks, setNetworks] = useState<NetworkType[]>([]);
  const [deleteAllowed, setDeleteAllowed] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyToClipboard = async (e: { preventDefault: () => void; }) => {
    e.preventDefault();
    try {
      // navigator.clipboard only works in secure contexts (https or localhost).
      // Fall back to a hidden textarea + execCommand when it's unavailable
      // (e.g. the console is opened over http://<LAN-IP>).
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(dockerCommand);
      } else {
        const ta = document.createElement('textarea');
        ta.value = dockerCommand;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  }
  useEffect(() => {
    async function getData() {
      const res = await fetch('/api/network');
      const data = await res.json();
      const loadedNetworks: NetworkType[] = data.networks || [];
      setNetworks(loadedNetworks);
      if (!editMode)
        setFormData((prevData) => ({ ...prevData, networkId: loadedNetworks[0]?._id || '' }));

      if (editMode) {
        const res = await fetch(`/api/connector`);
        const _connectors = await res.json();

        const numberOfConnectorsWithInNetwork = (_connectors?.connectors || []).filter((connector: ConnectorType) => connector.networkId === initialValues?.networkId).length;

        if (numberOfConnectorsWithInNetwork > 1) {
          setDeleteAllowed(true);
        }
        else {
          const res = await fetch(`/api/resource`);
          const _resources = await res.json();

          const numberOfResourcesWithInNetwork = (_resources?.resources || []).filter((resource: ResourceType) => resource.networkId === initialValues?.networkId).length;
          if (numberOfResourcesWithInNetwork === 0) {
            setDeleteAllowed(true);
          }
          else {
            setDeleteAllowed(false);
          }
        }
      }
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
    if (editMode) { // make PUT request
      const response = await fetch(`/api/connector`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData),
      });
      if (response.ok) toast.success(`Connector “${formData.name}” saved`);
      else toast.error('Could not save the connector. Check the details and try again.');
      closeModal();
    }
    else { // make POST request
      const dataToSend = {
        name: formData.name,
        networkId: formData.networkId,
        status: formData.status,
      };

      const response = await fetch(`/api/connector`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dataToSend),
      });
      if (!response.ok) {
        toast.error('Could not deploy the connector. Check the details and try again.');
        return;
      }
      const responseData = await response.json();
      const { ip, accessToken, refreshToken } = responseData;
      // The relay pin and relay key come from the machine's own setup, so only these
      // three values belong to this connector. README.md has the full order.
      const tokens =
        `ACCESS_TOKEN=${accessToken}\n` +
        `REFRESH_TOKEN=${refreshToken}\n` +
        `CONNECTOR_IP=${ip}\n`;
      setDockerCommand(
        `# Laptop (Docker): paste into WSL, in the repository folder\n` +
        `cat > infra/demo/.connector.env <<'EOF'\n${tokens}EOF\n\n` +
        `# Raspberry Pi: put the same three lines in /etc/sect/connector.env\n`
      );
      toast.success(`Connector “${formData.name}” created. Copy its tokens now.`);
      handleNextStep();
    }
  };

  const handleDelete = async () => {
    const response = await fetch(`/api/connector`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _id: formData._id }),
    });
    const data = await response.json();
    setConfirmDelete(false);
    if (data.error) {
      toast.error(data.error);
      return;
    }
    toast.success(`Connector “${formData.name}” deleted`);
    closeModal();
  };

  const stepLabel = activeStep === 1 ? 'Details' : 'Run Connector';

  return (
    <>
      <Modal
        title={editMode ? 'Edit Connector' : (activeStep === 1 ? 'New Connector' : 'Run Your Connector')}
        onClose={closeModal}
        maxWidth="max-w-xl"
        footer={
          activeStep === 2 ? (
            <button type="button" className="btn-primary" onClick={closeModal} autoFocus>
              Finish Deployment
            </button>
          ) : editMode ? (
            <>
              <button
                type="button"
                className="btn-destructive mr-auto"
                onClick={() => setConfirmDelete(true)}
                disabled={!deleteAllowed}
                title={deleteAllowed ? undefined : 'The only connector in a network with resources cannot be deleted'}
              >
                Delete Connector
              </button>
              <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
              <button type="submit" form="connector-form" className="btn-primary">Save Changes</button>
            </>
          ) : (
            <>
              <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
              <button type="submit" form="connector-form" className="btn-primary">Deploy Connector</button>
            </>
          )
        }
      >
        {!editMode && (
          <p className="mb-4 text-secondary text-ink-2" aria-live="polite">Step {activeStep} of 2: {stepLabel}</p>
        )}
        <form id="connector-form" onSubmit={handleSubmit}>
          {activeStep === 1 && (
            <div className="space-y-4 pb-2">
              <div>
                <label htmlFor="name" className="label">Name</label>
                <input
                  type="text"
                  name="name"
                  id="name"
                  value={formData.name}
                  onChange={handleChange}
                  className="field"
                  placeholder="e.g. prod-connector-1"
                  autoFocus={!editMode}
                  required
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="networkId" className="label">Network</label>
                  <select
                    name="networkId"
                    id="networkId"
                    value={formData.networkId}
                    onChange={handleChange}
                    className="field"
                    required
                    disabled={editMode}
                  >
                    {networks.map((network, index) => (
                      <option value={network._id} key={index}>{network.name} ({network.location})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="status" className="label">Status</label>
                  <select
                    name="status"
                    id="status"
                    value={connectorStatus}
                    onChange={(e) => {
                      setConnectorStatus(e.target.value);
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
            </div>
          )}

          {activeStep === 2 && (
            <div className="pb-2">
              <p className="mb-3 text-sm text-ink">
                These tokens are shown once, so copy them now. Start the gateway after you have also created the resource and policy.
              </p>
              <div className="code-block relative">
                <pre
                  tabIndex={0}
                  aria-label="Connector tokens"
                  className="mono max-h-64 overflow-auto whitespace-pre-wrap p-4 pr-24 [overflow-wrap:anywhere] text-left text-xs leading-relaxed"
                >
                  {dockerCommand}
                </pre>
                <button
                  type="button"
                  className={`code-copy ${copied ? 'is-copied' : ''}`}
                  onClick={copyToClipboard}
                  aria-live="polite"
                >
                  {copied ? <><CheckIcon size={14} /> Copied</> : 'Copy'}
                </button>
              </div>
            </div>
          )}
        </form>
      </Modal>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete Connector?"
          body={`“${formData.name}” will stop bridging traffic for its network. This cannot be undone.`}
          confirmLabel="Delete Connector"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
