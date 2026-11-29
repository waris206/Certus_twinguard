import { useState } from 'react';
import Modal from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';

export default function UserInviteModel({ closeModal }: { closeModal: () => void }) {
  const toast = useToast();
  const [formData, setFormData] = useState({ email: '', password: '' });
  const [sending, setSending] = useState(false);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({ ...prevData, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    try {
      const response = await fetch('/api/user', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData),
      });
      if (response.ok) {
        toast.success(`Added ${formData.email}`);
      } else {
        const { error } = await response.json().catch(() => ({ error: '' }));
        toast.error(error || 'Could not add the user. Check the email address and try again.');
      }
    } catch {
      toast.error('Could not send the invite. Check your connection and try again.');
    } finally {
      setSending(false);
    }
    closeModal();
  };

  return (
    <Modal
      title="New User"
      onClose={closeModal}
      maxWidth="max-w-md"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={closeModal}>Cancel</button>
          <button type="submit" form="user-invite-form" disabled={sending} className="btn-primary">
            {sending ? 'Adding…' : 'Add User'}
          </button>
        </>
      }
    >
      <form id="user-invite-form" onSubmit={handleSubmit}>
        <p className="mb-3 text-sm text-ink-2">
          They sign in with this email and the first password you set here. Leave the password
          empty if they sign in with Google or GitHub instead.
        </p>
        <label htmlFor="email" className="label">Email</label>
        <input
          type="email"
          name="email"
          id="email"
          onChange={handleChange}
          className="field mb-2"
          placeholder="someone@company.com"
          autoComplete="off"
          autoFocus
          required
        />
        <label htmlFor="password" className="label">First password</label>
        <input
          type="password"
          name="password"
          id="password"
          onChange={handleChange}
          className="field mb-2"
          placeholder="8 or more characters"
          autoComplete="new-password"
          minLength={8}
          maxLength={128}
        />
      </form>
    </Modal>
  );
}
