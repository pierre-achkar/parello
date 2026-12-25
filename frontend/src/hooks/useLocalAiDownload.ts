import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api";
import type { LocalModelInstall } from "../types";

const POLL_MS = 1000;
const running = (install: LocalModelInstall | null) => install?.state === "downloading" || install?.state === "loading";

/** One download of a Local AI model, as Settings › Models and the Brief tab offer it.
 *  The backend downloads one model at a time and keeps going when the screen that started it closes. */
export function useLocalAiDownload(model: string | undefined, onInstalled: () => void) {
  const [install, setInstall] = useState<LocalModelInstall | null>(null);
  const [problem, setProblem] = useState("");
  const done = useRef(onInstalled);
  done.current = onInstalled;
  const sawRunning = useRef(false);
  const seenStatus = useRef(false);
  const wanted = useRef(model);
  wanted.current = model;
  /** A status read that started before Download or Cancel is out of date. */
  const changes = useRef(0);
  const busy = running(install);

  const apply = useCallback((next: LocalModelInstall) => {
    const first = !seenStatus.current;
    seenStatus.current = true;
    if (running(next)) {
      if (!sawRunning.current) setProblem("");
      sawRunning.current = true;
    } else if (sawRunning.current) {
      sawRunning.current = false;
      // A failure of the selected model is shown from its status; another model's would vanish.
      setProblem(next.state === "failed" && next.model !== wanted.current
        ? `${next.model}: ${next.message || "The download failed."}` : "");
      if (next.state === "ready") done.current();
    } else if (first && next.state === "ready" && next.model === wanted.current) {
      done.current();   // it finished while no screen was watching
    }
    setInstall(next);
  }, []);

  const refresh = useCallback(async () => {
    const read = changes.current;
    try {
      const next = await api.getLocalInstall();
      if (read === changes.current) apply(next);
    } catch { /* the next read tries again */ }
  }, [apply]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [busy, refresh]);

  async function start() {
    if (!model) return;
    changes.current += 1;
    setProblem("");
    try {
      const next = await api.installLocalModel(model);
      sawRunning.current = true;
      apply(next);
    } catch (reason) {
      // Refused, for example because another download already runs: show that one.
      const now = await api.getLocalInstall().catch(() => null);
      if (now && running(now)) apply(now);
      else setProblem(reason instanceof Error ? reason.message : "The download could not start.");
    }
  }

  async function cancel() {
    changes.current += 1;
    setProblem("");
    try {
      apply(await api.cancelLocalInstall());
    } catch {
      setProblem("The download could not be cancelled.");
    }
  }

  const last = install?.model === model ? install?.state : undefined;
  return {
    busy,
    other: busy && install!.model !== model ? install!.model : null,
    progress: install?.state === "downloading"
      ? `Downloading…${install.total > 0 ? ` ${Math.floor(install.completed / install.total * 100)}%` : ""}`
      : install?.state === "loading" ? "Loading the model…" : "",
    canCancel: install?.state === "downloading",
    again: last === "failed" || last === "cancelled",
    error: problem || (last === "failed" ? install!.message : ""),
    start, cancel, refresh,
  };
}
