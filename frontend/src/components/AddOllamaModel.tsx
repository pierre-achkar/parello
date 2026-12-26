import { useEffect, useRef, useState } from "react";

import { api } from "../api";
import { useRecheck } from "../hooks/useRecheck";
import { KEEP_RUNNING, sizeGb } from "../models/preparationState";
import type { LocalModelCheck, LocalModelInstall } from "../types";
import { NotEnoughSpace } from "./NotEnoughSpace";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";

const POLL_MS = 500;
const VERDICT: Record<LocalModelCheck["fit"], string> = {
  fits: "Should run well on this Mac.",
  tight: "May run slowly; close other apps while using it.",
  too_large: "Too large for this Mac's memory.",
  unknown: "Fit can't be determined for this model.",
};
const message = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;
const gb = (value: number) => (Math.round(value * 10) / 10).toString();

function summary(r: LocalModelCheck): string {
  const parts = [r.size_bytes === null ? "Size unknown"
    : r.installed ? `Already installed in Ollama (${sizeGb(r.size_bytes)} GB)` : `About ${sizeGb(r.size_bytes)} GB download`];
  if (r.need_gb !== null) parts.push(`needs about ${gb(r.need_gb)} GB of memory (estimate)`);
  return `${parts.join(" · ")}.${r.memory_gb !== null ? ` This Mac has ${r.memory_gb} GB.` : ""}`;
}

/** In the words of the backend's `disk_warning`; an installed model only needs the 2 GB to spare. */
function spaceNeeded(r: LocalModelCheck): string {
  const size = sizeGb(r.size_bytes ?? 0);
  const need = r.installed ? "2 GB to spare" : `${size} GB${(r.free_disk_gb ?? 0) >= size ? " plus 2 GB to spare" : ""}`;
  return `It needs ${need}, and ${r.free_disk_gb} GB is free on this Mac.`;
}

interface Props { open: boolean; onClose: () => void; onInstalled: () => void }

export function AddOllamaModel({ open, onClose, onInstalled }: Props) {
  const [model, setModel] = useState("");
  const [report, setReport] = useState<LocalModelCheck | null>(null);
  const [install, setInstall] = useState<LocalModelInstall | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const installing = install?.state === "downloading" || install?.state === "loading" || install?.state === "cancelling";
  const done = useRef(onInstalled);
  done.current = onInstalled;

  useEffect(() => {
    if (!installing) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getLocalInstall();
        if (stopped) return;
        if (next.state === "ready") done.current();
        else if (next.state === "failed") setError(next.message || "The model could not be added.");
        setInstall(next);
      } catch (reason) {
        if (!stopped) setError(message(reason, "Install status is unavailable."));
      }
    }, POLL_MS);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [installing]);

  const full = report?.disk === "insufficient";
  // The check asks Ollama's website, so it is repeated only once there is more free space.
  useRecheck(full && !busy, async () => {
    const { free_disk_gb } = await api.getLocalFreeSpace();
    if ((free_disk_gb ?? 0) <= (report!.free_disk_gb ?? 0)) return;
    const next = await api.checkLocalModel(report!.model);
    setReport((current) => current === report ? next : current);
  });

  async function run(action: () => Promise<void>, fallback: string) {
    setError("");
    setBusy(true);
    try { await action(); } catch (reason) { setError(message(reason, fallback)); } finally { setBusy(false); }
  }

  const progress = install?.state === "downloading"
    ? `Downloading…${install.total > 0 ? ` ${Math.floor(install.completed / install.total * 100)}% of ${sizeGb(install.total)} GB` : ""}`
    : install?.state === "cancelling" ? "Cancelling…"
    : install?.state === "loading" ? "Loading in Ollama…" : "";

  return (
    <Modal open={open} onClose={onClose} size="compact" title="Add Ollama model">
      <div className="list-editor">
        <label htmlFor="ollama-model-id">Ollama model ID</label>
        <div style={{ display: "flex", gap: 8 }}>
          <input id="ollama-model-id" type="text" style={{ flex: 1 }} data-autofocus value={model} placeholder="model:tag" disabled={installing}
            onChange={(event) => { setModel(event.currentTarget.value); setReport(null); setInstall(null); setError(""); }} />
          <Button variant="secondary" disabled={busy || installing || !model.trim()}
            onClick={() => void run(async () => {
              setReport(null);
              setReport(await api.checkLocalModel(model.trim()));
            }, "The model could not be checked.")}>Check</Button>
        </div>
        {report && <div role="status">
          {report.ollama === "not_running" ? <p>{report.message}</p> : <>
            <p>{summary(report)}</p>
            <p>{VERDICT[report.fit]}</p>
          </>}
        </div>}
        {full && <NotEnoughSpace model={report.model}>{spaceNeeded(report)}</NotEnoughSpace>}
        {progress && <p role="status">{progress}</p>}
        {install?.state === "downloading" && <p>{KEEP_RUNNING}</p>}
        {error && <p className="is-error" role="alert">{error}</p>}
        <div className="list-editor-actions">
          {installing ? <>
            <Button variant="ghost" disabled={busy || install?.state === "cancelling"} onClick={() => void run(async () => {
              setInstall(await api.cancelLocalInstall());
            }, "The download could not be cancelled.")}>Cancel download</Button>
            <Button variant="primary" onClick={onClose}>Continue in the background</Button>
          </> : <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!report?.can_download || busy}
              onClick={() => void run(async () => {
                setInstall(await api.installLocalModel(report!.model));
              }, "The download could not start.")}>
              {report?.installed ? "Use model" : "Download and use"}
            </Button>
          </>}
        </div>
      </div>
    </Modal>
  );
}
