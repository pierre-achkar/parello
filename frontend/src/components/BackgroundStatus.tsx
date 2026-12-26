/** A small persistent indicator for work going on in the background: a model
 *  download, and briefs being written.
 *
 *  Both are visible from anywhere in the app, not just the screen they were
 *  started on: wander off and you would otherwise have no sign anything is
 *  still happening until you think to go back and check.
 *
 *  It sits in the sidebar above Settings, so it never covers a page. In a
 *  narrow window, where the sidebar is a bar on top, it floats at the bottom.
 */

import { jobDisplayTitle } from "../format";
import { KEEP_RUNNING, KEEP_RUNNING_SHORT } from "../models/preparationState";
import type { Job } from "../types";

interface Props {
  download?: { text: string; percent: number | null; keepRunning: boolean } | null;
  onOpenDownload: () => void;
  jobs: Job[];          // pre-filtered to job.brief_generating -- see App.tsx
  onOpenJob: (id: string) => void;
}

export function BackgroundStatus({ download, onOpenDownload, jobs, onOpenJob }: Props) {
  if (!download && jobs.length === 0) return null;
  const detail = download && [download.percent === null ? "" : `${download.percent}%`, download.keepRunning ? KEEP_RUNNING_SHORT : ""]
    .filter(Boolean).join(" · ");

  return (
    <div className="bg-status">
      {download && (
        <button type="button" className="bg-status-row is-download" title={download.keepRunning ? KEEP_RUNNING : undefined} onClick={onOpenDownload}>
          <span className="spinner" />
          <span className="bg-status-text"><b>{download.text}</b>{detail}</span>
        </button>
      )}
      {jobs.map((job) => (
        <button key={job.id} className="bg-status-row" title={jobDisplayTitle(job)} onClick={() => onOpenJob(job.id)}>
          <span className="spinner" />
          <span className="bg-status-text">
            Writing brief<b>{jobDisplayTitle(job)}</b>
          </span>
        </button>
      ))}
    </div>
  );
}
