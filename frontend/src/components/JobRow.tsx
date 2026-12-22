import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { isActive, jobDisplayTitle, metaLine, olderDate, recency } from "../format";
import type { Job } from "../types";

interface Props {
  job: Job;
  /** How many versions of this recording the row stands for. */
  versions?: number;
  onOpen: (id: string) => void;
  onRemove: (job: Job) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onRetry: (id: string) => Promise<void>;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function meta(job: Job, versions: number, percent: number | null): string {
  if (job.status === "error") return job.error || "The transcription did not finish.";
  return [
    isActive(job) && job.retry_of ? "New transcript version" : "",
    metaLine(job),
    percent === null ? "" : `${percent}%`,
    versions > 1 ? `${versions} versions` : "",
  ].filter(Boolean).join(" · ");
}

export function JobRow({ job, versions = 1, onOpen, onRemove, onRename, onCancel, onRetry }: Props) {
  // The name being typed, or null when the row is not being renamed.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [action, setAction] = useState<"cancel" | "retry" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);

  const name = jobDisplayTitle(job);
  const active = isActive(job);
  const running = job.status === "running";
  const percent = running && !job.indeterminate ? Math.round(job.progress * 100) : null;
  const created = (job.created_at || 0) * 1000;
  const retryable = !active && job.retryable;
  const failed = !active && job.status !== "done";

  function closeRename() {
    // Saving takes a moment; the user may be typing somewhere else by now.
    const focused = document.activeElement;
    const restore = !focused || focused === document.body || row.current?.contains(focused);
    flushSync(() => { setDraft(null); setError(null); setSaving(false); });
    if (restore) renameButton.current?.focus();
  }

  async function saveName() {
    const title = draft?.trim();
    if (saving) return;
    if (!title) { setError("Enter a name."); return; }
    if (title === name) { closeRename(); return; }
    setSaving(true);
    setError(null);
    try {
      await onRename(job.id, title);
      closeRename();
    } catch (reason) {
      setError((reason as Error).message);
      setSaving(false);
    }
  }

  async function runAction(kind: "cancel" | "retry") {
    setAction(kind);
    setError(null);
    try {
      await (kind === "cancel" ? onCancel(job.id) : onRetry(job.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The recording could not be updated.");
    } finally {
      setAction(null);
    }
  }

  const problem = error && <span className="row-error" role="alert">{error}</span>;

  if (draft !== null) {
    return (
      <div className="trow" ref={row}>
        <div className="trow-open">
          <span aria-hidden="true" className={`dot ${job.status}`} />
          <input className="ed-input" aria-label="Recording name" style={{ maxWidth: 420 }} autoFocus maxLength={120}
                 readOnly={saving} value={draft} onChange={(event) => setDraft(event.target.value)}
                 onKeyDown={(event) => {
                   if (event.nativeEvent.isComposing) return;
                   if (event.key === "Enter") { event.preventDefault(); void saveName(); }
                   if (event.key === "Escape" && !saving) { event.preventDefault(); closeRename(); }
                 }} />
        </div>
        <span className="acts is-static">
          <button className="btn ghost sm" type="button" disabled={saving} onClick={closeRename}>Cancel</button>
          <button className="list-btn is-primary" type="button" disabled={saving} onClick={() => void saveName()}>
            {saving ? "Saving…" : "Save"}
          </button>
        </span>
        {problem}
      </div>
    );
  }

  return (
    <div className={`trow${failed && retryable ? " has-retry" : ""}`}>
      <button type="button" className="trow-open" onClick={() => onOpen(job.id)}>
        <span aria-hidden="true" className={`dot ${job.status}`} />
        <span className="body">
          <span className="name">{name}</span>
          <span className={`meta ${active ? "running" : job.status === "error" ? "error" : ""}`}>{meta(job, versions, percent)}</span>
          {running && (
            <span className={`tprog${percent === null ? " is-unmeasured" : ""}`} role="progressbar" aria-label={`${name} progress`}
                  aria-valuenow={percent ?? undefined}>
              <i style={percent === null ? undefined : { width: `${percent}%` }} />
            </span>
          )}
        </span>
        {job.status === "error" && <span className="pill pill--error">Failed</span>}
        <span className="time" title={fullDate.format(created)}>
          {recency(created) === "older" ? olderDate(created) : clock.format(created)}
        </span>
        {!active && (
          <span className="chev">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                 strokeLinecap="round" strokeLinejoin="round"><path d="m9 6 6 6-6 6" /></svg>
          </span>
        )}
      </button>
      {active ? job.cancellable && (
        <span className="acts is-static">
          <button className="btn ghost sm" type="button" disabled={action !== null} onClick={() => void runAction("cancel")}>
            {action === "cancel" ? "Cancelling…" : "Cancel"}
          </button>
        </span>
      ) : (
        // Shown on hover and whenever the row has keyboard focus; always in the tab order.
        <span className="acts">
          <button ref={renameButton} aria-label={`Rename ${name}`} className="btn ghost sm rename-action" type="button"
                  onClick={() => { setError(null); setDraft(name); }}>Rename</button>
          {retryable && !failed && (
            <button type="button" className="btn ghost sm" disabled={action !== null} onClick={() => void runAction("retry")}>
              {action === "retry" ? "Retrying…" : "Transcribe again"}
            </button>
          )}
          <button className="btn ghost danger sm rm" type="button" disabled={action !== null} onClick={() => onRemove(job)}>Remove</button>
        </span>
      )}
      {failed && retryable && (
        <button className="fb-btn trow-retry" type="button" disabled={action !== null} onClick={() => void runAction("retry")}>
          {action === "retry" ? "Retrying…" : "Retry"}
        </button>
      )}
      {problem}
    </div>
  );
}
