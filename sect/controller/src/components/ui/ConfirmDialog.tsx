'use client'
import React, { useId } from 'react';
import Modal from './Modal';

type ConfirmDialogProps = {
  title: string;
  body: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Gate for destructive actions. Say exactly what will happen in `body`, name
 * the action on the button ("Delete Policy", not "OK"). Focus starts on Cancel.
 */
export default function ConfirmDialog({ title, body, confirmLabel = 'Confirm', danger, onConfirm, onCancel }: ConfirmDialogProps) {
  const bodyId = useId();
  return (
    <Modal
      title={title}
      onClose={onCancel}
      maxWidth="max-w-sm"
      role="alertdialog"
      describedBy={bodyId}
      footer={
        <>
          <button type="button" onClick={onCancel} className="btn-secondary" autoFocus>
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={danger ? 'btn-destructive btn-solid' : 'btn-primary'}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p id={bodyId} className="text-sm text-ink">{body}</p>
    </Modal>
  );
}
