import { useState } from 'react';
import Modal from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';

export default function GroupCreationModal({ closeModal }: { closeModal: () => void }) {
  const toast = useToast();
  const [formData, setFormData] = useState({ groupName: '' });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const response = await fetch('/api/group', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: formData.groupName }),
    });
    if (response.ok) toast.success(`Group “${formData.groupName}” created`);
    else toast.error('Could not create the group. Check the name and try again.');
    closeModal();
  };

  return (
    <Modal
      title="New Group"
      onClose={closeModal}
      maxWidth="max-w-md"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
          <button type="submit" form="group-create-form" className="btn-primary">Create Group</button>
        </>
      }
    >
      <form id="group-create-form" onSubmit={handleSubmit}>
        <p className="mb-3 text-sm text-ink-2">Groups collect users so policies can target them together.</p>
        <label htmlFor="groupName" className="label">Name</label>
        <input
          type="text"
          name="groupName"
          id="groupName"
          value={formData.groupName}
          onChange={handleChange}
          className="field mb-2"
          placeholder="e.g. engineering"
          autoFocus
          required
        />
      </form>
    </Modal>
  );
}
