/** A small persistent indicator for briefs generating in the background.
 *
 *  `job.brief_generating` is visible the moment it's true, from anywhere in
 *  the app -- not just the Brief tab of the job it belongs to -- because the
 *  alternative (only the Reader knowing) is exactly the bug this exists to
 *  avoid: start a brief, wander off to History or Settings, and have no
 *  sign anything is still happening until you think to go back and check.
 *
 *  Bottom-left, deliberately not sharing a corner with the live-recording
 *  panel (top/right): both can be up at once -- a brief for an old meeting
 *  generating while a new one is being recorded is an ordinary thing to do.
 */

import { jobDisplayTitle } from "../format";
import type { Job } from "../types";

interface Props {
  jobs: Job[];          // pre-filtered to job.brief_generating -- see App.tsx
  onOpen: (id: string) => void;
}

export function BriefStatusBar({ jobs, onOpen }: Props) {
  if (jobs.length === 0) return null;

  return (
    <div className="brief-status">
      {jobs.map((job) => (
        <button key={job.id} className="brief-status-row" onClick={() => onOpen(job.id)}>
          <span className="spinner" />
          <span className="brief-status-text">
            Generating brief · <b>{jobDisplayTitle(job)}</b>
          </span>
        </button>
      ))}
    </div>
  );
}
