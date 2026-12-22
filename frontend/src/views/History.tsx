/** The one list of recordings on Transcribe: running, failed and finished, by day. */

import { memo, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { api } from "../api";
import { JobRow } from "../components/JobRow";
import { ConfirmModal } from "../components/ui/ConfirmModal";
import { toast } from "../components/ui/Toast";
import { isActive, jobDisplayTitle, latestPerRecording, RECENCY_LABEL, recency, type Recency } from "../format";
import type { Job } from "../types";

interface Props {
  jobs: Job[];
  onOpen: (id: string) => void;
  onRefresh: () => Promise<Job[]>;
  loading?: boolean;
  error?: string | null;
  onRetryJobs?: () => void;
}

/** Row actions; titles saved in the UI show before the next refresh. */
function useJobActions(jobs: Job[], onRefresh: () => Promise<Job[]>) {
  const [savedTitles, setSavedTitles] = useState<Record<string, string>>({});
  const titleSaveSequence = useRef(0);
  const latestTitleSave = useRef<Record<string, number>>({});

  const visibleJobs = jobs.map((job) => savedTitles[job.id]
    ? { ...job, title: savedTitles[job.id] }
    : job);

  async function rename(id: string, title: string) {
    const saved = await api.renameRecording(id, title);
    const sequence = ++titleSaveSequence.current;
    latestTitleSave.current[id] = sequence;
    setSavedTitles((previous) => ({ ...previous, [id]: saved.title }));
    // Not awaited: the row leaves its editor at once and shows the saved title.
    void onRefresh().catch(() => {}).finally(() => {
      if (latestTitleSave.current[id] !== sequence) return;
      delete latestTitleSave.current[id];
      setSavedTitles((previous) => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
    });
  }

  async function cancel(id: string) {
    await api.cancelJob(id);
    toast("Cancelled");
    await onRefresh();
  }

  async function retry(id: string) {
    await api.retryJob(id);
    await onRefresh();
  }

  return { visibleJobs, rename, cancel, retry };
}

function RemoveDialog({ job, others, onClose, onRemoved }: {
  job: Job;
  /** Other versions of the same recording, which stay. */
  others: number;
  onClose: () => void;
  /** Also closes the dialog. */
  onRemoved: () => Promise<unknown>;
}) {
  const [withFiles, setWithFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = jobDisplayTitle(job);

  async function remove() {
    setBusy(true);
    setError("");
    try {
      await api.deleteJob(job.id, withFiles);
      toast(`Removed “${name}”`);
      await onRemoved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The recording could not be removed.");
      setBusy(false);
    }
  }

  return (
    <ConfirmModal open title="Remove this recording?" confirmLabel="Remove" busy={busy} error={error}
                  onCancel={() => { if (!busy) onClose(); }} onConfirm={() => void remove()}>
      {withFiles ? `“${name}” and its transcript will be removed from this Mac.`
        : `“${name}” will be removed from this list. Its files stay on this Mac.`}
      {others > 0 && ` ${others} other ${others === 1 ? "version stays" : "versions stay"} in the list.`}
      <span className="sub">This can’t be undone.</span>
      <label className="confirm-check">
        <input type="checkbox" checked={withFiles} disabled={busy} onChange={(event) => setWithFiles(event.target.checked)} />
        Also delete its audio and results from disk
      </label>
    </ConfirmModal>
  );
}

/** Memoized: during a recording the page around it renders many times a second. */
export const History = memo(function History({ jobs, onOpen, onRefresh, loading = false, error = null, onRetryJobs = () => {} }: Props) {
  const titleId = useId();
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<Job | null>(null);
  const { visibleJobs, rename, cancel, retry } = useJobActions(jobs, onRefresh);

  // A running job has its own row, also while an earlier version of the recording is listed.
  const finished = latestPerRecording(visibleJobs.filter((job) => !isActive(job)));
  const versions = new Map(finished.map((entry) => [entry.job.id, entry.versions]));
  const count = latestPerRecording(visibleJobs).length;
  const q = query.trim().toLowerCase();
  const rows = [...visibleJobs.filter(isActive), ...finished.map((entry) => entry.job)]
    .filter((job) => !q || jobDisplayTitle(job).toLowerCase().includes(q) || job.filename.toLowerCase().includes(q))
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  const groups: Record<Recency, Job[]> = { today: [], yesterday: [], older: [] };
  for (const job of rows) groups[recency((job.created_at || 0) * 1000)].push(job);
  const initialLoading = loading && jobs.length === 0;

  return (
    <section className="tsection meeting-history" aria-labelledby={titleId} aria-busy={loading}>
      <div className="dc-hist-head">
        <h2 className="list-heading" id={titleId}>History</h2>
        <span className="tool-count">{count} {count === 1 ? "recording" : "recordings"}</span>
        <span className="grow" />
        <label className="list-search dc-search">
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input ref={search} aria-label="Search recordings" placeholder="Search recordings" type="search" value={query}
                 autoCorrect="off" autoCapitalize="off" spellCheck={false}
                 onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>

      {initialLoading && <p className="list-empty" role="status">Loading recordings…</p>}
      {error && (
        <div className="meeting-history__error" role="alert">
          <span>{error}</span><button type="button" onClick={onRetryJobs}>Try again</button>
        </div>
      )}
      {(Object.keys(groups) as Recency[]).map((group) => groups[group].length > 0 && (
        <div className={`day-group day-group--${group}`} key={group}>
          <h3 className="list-caption">{RECENCY_LABEL[group]}</h3>
          <div className="rowlist tlist">
            {groups[group].map((job) => <JobRow key={job.id} job={job} versions={versions.get(job.id)} onOpen={onOpen}
              onRemove={setRemoving} onRename={rename} onCancel={cancel} onRetry={retry} />)}
          </div>
        </div>
      ))}
      {rows.length === 0 && !initialLoading && (jobs.length > 0 || !error) && (
        <p className="list-empty">
          {q ? `No recording matches “${query.trim()}”.` : "No recordings yet. Start one above or drop in a file."}
        </p>
      )}
      {removing && <RemoveDialog job={removing} others={(versions.get(removing.id) ?? 1) - 1} onClose={() => setRemoving(null)}
        onRemoved={async () => {
          await onRefresh();
          flushSync(() => setRemoving(null)); // the open dialog would take the focus back
          search.current?.focus();
        }} />}
    </section>
  );
});
