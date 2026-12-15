/** The job list and its polling.
 *
 *  Same cadence the pre-React UI used: 1.2 s while anything is queued or
 *  running, 5 s when the queue is idle. A single in-flight guard keeps a slow
 *  response from stacking up requests behind it.
 *
 *  A brief generating counts as "busy" here too, even though the job itself
 *  is `done` -- otherwise a tab that navigated away mid-generation and came
 *  back would sit on the slow 5 s cadence for up to that long before showing
 *  the result. `isActive` itself is left alone: it also governs unrelated
 *  things (the transcription spinner, whether a job can be deleted) where a
 *  finished job's brief has no business changing the answer.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api";
import { isActive } from "../format";
import type { Job } from "../types";

const BUSY_MS = 1200;
const IDLE_MS = 5000;

export function useJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const queuedRefresh = useRef<Promise<Job[]> | null>(null);
  const resolveQueuedRefresh = useRef<((jobs: Job[]) => void) | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async (): Promise<Job[]> => {
    if (inFlight.current) {
      if (!queuedRefresh.current) {
        queuedRefresh.current = new Promise((resolve) => {
          resolveQueuedRefresh.current = resolve;
        });
      }
      return queuedRefresh.current;
    }
    inFlight.current = true;
    let next: Job[] = [];
    try {
      next = await api.listJobs();
      setJobs(next);
      setError(null);
      return next;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Meetings could not be loaded.");
      return [];
    } finally {
      setLoading(false);
      inFlight.current = false;
      const resolveQueued = resolveQueuedRefresh.current;
      resolveQueuedRefresh.current = null;
      queuedRefresh.current = null;
      if (resolveQueued) void refresh().then(resolveQueued);
    }
  }, []);

  useEffect(() => {
    let stopped = false;

    const tick = async () => {
      const next = await refresh();
      if (stopped) return;
      const busy = next.some((j) => isActive(j) || j.brief_generating);
      timer.current = window.setTimeout(tick, busy ? BUSY_MS : IDLE_MS);
    };
    void tick();

    return () => {
      stopped = true;
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [refresh]);

  return { jobs, loading, error, refresh };
}
