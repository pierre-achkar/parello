import type { ReactNode } from "react";
import { Modal } from "./Modal";

interface Props {
  open: boolean; title: string; confirmLabel: string; busy?: boolean; error?: string;
  onCancel: () => void; onConfirm: () => void; children: ReactNode;
}

export function ConfirmModal({ open, title, confirmLabel, busy, error, onCancel, onConfirm, children }: Props) {
  return (
    <Modal open={open} size="compact" className="ed-modal" title={title} onClose={onCancel}>
      <div className="ed-body">
        <p className="confirm-text">{children}</p>
        {error && <p className="list-caption is-error" role="alert">{error}</p>}
      </div>
      <div className="ed-foot">
        <span className="grow" />
        <button className="list-btn" type="button" data-autofocus onClick={onCancel}>Cancel</button>
        <button className="btn-danger" type="button" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}
