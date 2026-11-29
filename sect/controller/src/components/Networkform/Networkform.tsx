import { useState } from 'react';
import { Network as NetworkType } from '@/types/network';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';

export default function NetworkFormModal({ closeModal, initialValues }: { closeModal: () => void, initialValues?: NetworkType }) {
  const toast = useToast();
  const editMode = Boolean(initialValues);
  const [formData, setFormData] = useState<NetworkType>({
    _id: initialValues?._id || '',
    location: initialValues?.location || '',
    name: initialValues?.name || '',
  });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const title = editMode ? 'Edit Network' : 'New Network';

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const response = await fetch(`/api/network`, {
      method: editMode ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData),
    });
    if (response.ok) toast.success(`Network “${formData.name}” ${editMode ? 'saved' : 'created'}`);
    else toast.error('Could not save the network. Check the details and try again.');
    closeModal();
  };

  const handleDelete = async () => {
    const response = await fetch(`/api/network`, {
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
    toast.success(`Network “${formData.name}” deleted`);
    closeModal();
  };

  return (
    <>
      <Modal
        title={title}
        onClose={closeModal}
        maxWidth="max-w-md"
        footer={
          <>
            {editMode && (
              <button type="button" className="btn-destructive mr-auto" onClick={() => setConfirmDelete(true)}>
                Delete Network
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
            <button type="submit" form="network-form" className="btn-primary">
              {editMode ? 'Save Changes' : 'Create Network'}
            </button>
          </>
        }
      >
        <form id="network-form" onSubmit={handleSubmit}>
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
                placeholder="e.g. aws-prod-vpc"
                autoFocus
                required
              />
            </div>
            <div>
              <label htmlFor="location" className="label">Location</label>
              <input
                type="text"
                name="location"
                id="location"
                value={formData.location}
                onChange={handleChange}
                className="field"
                placeholder="e.g. AWS, On-prem, Azure"
                required
              />
            </div>
          </div>
        </form>
      </Modal>

      {confirmDelete && (
        <ConfirmDialog
          title="Delete Network?"
          body={`“${formData.name}” (${formData.location}) will be deleted. A network that still has connectors or resources cannot be deleted; remove those first.`}
          confirmLabel="Delete Network"
          danger
          onConfirm={handleDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
