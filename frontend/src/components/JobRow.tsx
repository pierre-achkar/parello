import { useState, type FormEvent, type MouseEvent } from "react";

import { ChevRight } from "../icons";
import { isActive, jobDisplayTitle, metaLine, timeLabel } from "../format";
import type { Job } from "../types";

interface Props {
  job: Job;
  /** Versions of this recording; set where one row stands for the whole recording. */
  versions?: number;
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onRetry: (id: string) => Promise<void>;
}

export function JobRow({ job, versions, onOpen, onRemove, onRename, onCancel, onRetry }: Props) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [action, setAction] = useState<"cancel" | "retry" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const active = isActive(job);
  const metaClass = active ? "running" : job.status === "error" ? "error" : "";

  function beginRename(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    setTitle(jobDisplayTitle(job));
    setError(null);
    setEditing(true);
  }

  async function saveTitle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalized = title.trim();
    if (!normalized) {
      setError("Enter a title.");
      return;
    }
    if (normalized === jobDisplayTitle(job)) {
      setEditing(false);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await onRename(job.id, normalized);
      setEditing(false);
    } catch (renameError) {
      setError((renameError as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function runAction(kind: "cancel" | "retry") {
    setAction(kind);
    setActionError(null);
    try {
      await (kind === "cancel" ? onCancel(job.id) : onRetry(job.id));
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "The meeting could not be updated.");
    } finally {
      setAction(null);
    }
  }

  return (
    <div className="trow">
      <button type="button" className="trow-open" onClick={() => onOpen(job.id)}>
        <span className={`dot ${job.status}`} aria-hidden="true" />
        <span className="body">
          <span className="name">{jobDisplayTitle(job)}</span>
          <span className={`meta ${metaClass}`}>{versions === undefined && job.retry_of ? "New transcript version · " : ""}{metaLine(job)}{versions && versions > 1 ? ` · ${versions} versions` : ""}</span>
          {active && <progress className="job-progress" aria-label={`${jobDisplayTitle(job)} progress`} max={1}
            {...(!job.indeterminate ? { value: job.progress } : {})} />}
        </span>
        <span className="time">{timeLabel(job)}</span>
        <span className="chev"><ChevRight /></span>
      </button>

      {editing && (
        <form className="rename-form" onSubmit={(event) => { void saveTitle(event); }}>
          <input
            aria-label="Recording title"
            autoFocus
            disabled={saving}
            maxLength={120}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setEditing(false);
              }
            }}
          />
          <button className="btn sm" type="submit" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button className="btn ghost sm" type="button" disabled={saving}
                  onClick={() => setEditing(false)}>
            Cancel
          </button>
          {error && <span className="rename-error" role="alert">{error}</span>}
        </form>
      )}

      {active && job.cancellable && (
        <button type="button" className="btn ghost sm" disabled={action !== null}
                onClick={() => void runAction("cancel")}>
          {action === "cancel" ? "Cancelling…" : "Cancel transcription"}
        </button>
      )}
      {/* Shown on hover and whenever the row has keyboard focus; always in the tab order. */}
      <span className="acts">
        {!editing && (
          <button className="btn ghost sm rename-action" aria-label={`Rename ${jobDisplayTitle(job)}`}
                  onClick={beginRename}>
            Rename
          </button>
        )}
        {!active && job.retryable && (
          <button type="button" className="btn ghost sm" disabled={action !== null}
                  onClick={() => void runAction("retry")}>
            {action === "retry" ? "Retrying…" : job.status === "done" ? "Transcribe again" : "Retry"}
          </button>
        )}
        {!active && (
          <button type="button" className="btn ghost danger sm rm" disabled={action !== null}
                  onClick={() => onRemove(job.id)}>
            Remove
          </button>
        )}
      </span>
      {actionError && <span className="row-error" role="alert">{actionError}</span>}
    </div>
  );
}
