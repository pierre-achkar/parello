/** The Transcribe page's job lists: what is running, and the searchable recordings. */

import { useId, useRef, useState } from "react";

import { api } from "../api";
import { JobRow } from "../components/JobRow";
import { SearchIcon } from "../icons";
import { groupByDate, isActive, jobDisplayTitle, latestPerRecording } from "../format";
import type { Job } from "../types";

/** How many finished recordings show before "Show All Recordings". */
export const RECENT_COUNT = 3;

interface Props {
  jobs: Job[];
  onOpen: (id: string) => void;
  onRefresh: () => Promise<Job[]>;
  loading?: boolean;
  error?: string | null;
  onRetryJobs?: () => void;
}

/** Row actions shared by both lists; titles saved in the UI show before the next refresh. */
function useJobActions(jobs: Job[], onRefresh: () => Promise<Job[]>) {
  const [savedTitles, setSavedTitles] = useState<Record<string, string>>({});
  const titleSaveSequence = useRef(0);
  const latestTitleSave = useRef<Record<string, number>>({});

  const visibleJobs = jobs.map((job) => savedTitles[job.id]
    ? { ...job, title: savedTitles[job.id] }
    : job);

  async function remove(id: string) {
    const withFiles = confirm(
      "Remove this job.\n\n" +
      "OK — also delete its audio and results from disk\n" +
      "Cancel — keep the files",
    );
    await api.deleteJob(id, withFiles).catch((err: Error) => alert(err.message));
    onRefresh();
  }

  async function rename(id: string, title: string) {
    const saved = await api.renameRecording(id, title);
    const sequence = ++titleSaveSequence.current;
    latestTitleSave.current[id] = sequence;
    setSavedTitles((previous) => ({ ...previous, [id]: saved.title }));
    try {
      await onRefresh();
    } finally {
      if (latestTitleSave.current[id] === sequence) {
        delete latestTitleSave.current[id];
        setSavedTitles((previous) => {
          const next = { ...previous };
          delete next[id];
          return next;
        });
      }
    }
  }

  async function cancel(id: string) {
    await api.cancelJob(id);
    await onRefresh();
  }

  async function retry(id: string) {
    await api.retryJob(id);
    await onRefresh();
  }

  return { visibleJobs, remove, rename, cancel, retry };
}

/** Queued and running jobs, only while there are any. */
export function InProgress({ jobs, onOpen, onRefresh }: Pick<Props, "jobs" | "onOpen" | "onRefresh">) {
  const titleId = useId();
  const { visibleJobs, remove, rename, cancel, retry } = useJobActions(jobs, onRefresh);
  const active = visibleJobs.filter(isActive);
  if (!active.length) return null;
  return (
    <section className="tsection" aria-labelledby={titleId}>
      <div className="tsection__head">
        <h2 id={titleId}>In progress</h2>
        <span>{active.length} running</span>
      </div>
      <div className="rowlist tlist">
        {active.map((job) => <JobRow key={job.id} job={job} onOpen={onOpen}
          onRemove={remove} onRename={rename} onCancel={cancel} onRetry={retry} />)}
      </div>
    </section>
  );
}

export function History({ jobs, onOpen, onRefresh, loading = false, error = null, onRetryJobs = () => {} }: Props) {
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const { visibleJobs, remove, rename, cancel, retry } = useJobActions(jobs, onRefresh);

  // Running jobs live in "In progress"; this list is finished and failed recordings, newest first.
  const recordings = latestPerRecording(visibleJobs.filter((job) => !isActive(job)));
  const versionCount = new Map(recordings.map((r) => [r.job.id, r.versions]));
  const settled = recordings.map((r) => r.job);
  const q = expanded ? query.trim().toLowerCase() : "";
  const matching = q ? settled.filter((j) =>
    jobDisplayTitle(j).toLowerCase().includes(q) || j.filename.toLowerCase().includes(q)) : settled;
  const shown = expanded ? matching : matching.slice(0, RECENT_COUNT);
  const initialLoading = loading && jobs.length === 0;
  const showEmpty = !initialLoading && shown.length === 0
    && (jobs.length > 0 || (!loading && !error));

  async function clearFinished() {
    const finished = jobs.filter((j) => !isActive(j));
    if (!finished.length) return;
    const withFiles = confirm(
      `Remove ${finished.length} finished job(s).\n\n` +
      `OK  — also delete their audio and results from disk\n` +
      `Cancel — keep the files, just clear the list`,
    );
    await Promise.all(finished.map((j) => api.deleteJob(j.id, withFiles).catch(() => {})));
    onRefresh();
  }

  const row = (job: Job) => <JobRow key={job.id} job={job} versions={versionCount.get(job.id) ?? 1} onOpen={onOpen}
    onRemove={remove} onRename={rename} onCancel={cancel} onRetry={retry} />;

  return (
    <section className="tsection meeting-history" aria-labelledby={titleId} aria-busy={loading}>
      <div className="tsection__head">
        <h2 id={titleId}>{expanded ? "All transcriptions" : "History"}</h2>
        {expanded && <button type="button" className="btn ghost danger sm" onClick={clearFinished}>Clear Finished</button>}
      </div>
      {expanded && (
        <div className="find-row">
          <div className="find-wrap">
            <SearchIcon />
            <input type="search" placeholder="Search recordings…" aria-label="Search recordings" value={query}
                   onChange={(e) => setQuery(e.target.value)} />
          </div>
        </div>
      )}

      {initialLoading ? (
        <div className="meeting-history__loading" role="status">Loading meetings…</div>
      ) : null}
      {error && (
        <div className="meeting-history__error" role="alert">
          <span>{error}</span><button type="button" onClick={onRetryJobs}>Try again</button>
        </div>
      )}
      {showEmpty ? (
        <div className="empty">
          {settled.length
            ? "No matches."
            : "No recordings yet. Record a meeting or transcribe a file to begin."}
        </div>
      ) : shown.length > 0 ? (
        expanded
          ? groupByDate(shown).map(([label, group]) => (
            <div className="hist-group" key={label}>
              <h3>{label}</h3>
              <div className="rowlist">{group.map(row)}</div>
            </div>
          ))
          : <div className="rowlist tlist">{shown.map(row)}</div>
      ) : null}

      {settled.length > RECENT_COUNT && (
        <button type="button" className="btn ghost tsection__toggle" aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show Fewer" : `Show All Recordings (${settled.length})`}
        </button>
      )}
    </section>
  );
}
