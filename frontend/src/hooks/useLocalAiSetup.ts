import { useEffect, useState } from "react";

import { api, LOCAL_AI_INSTALL_STARTED } from "../api";
import { installProgress, sizeGb } from "../models/preparationState";
import type { LocalModelCheck, LocalModelInstall, ModelRow } from "../types";

const RECHECK_MS = 2000;
const RECHECK_TRIES = 15;
const FAILED = "Download failed. You can add Local AI later in Settings › Models.";

// Optional Local AI download for first-run setup. Every failure stays in this row,
// and the download is never cancelled on unmount: the backend keeps going.
// `active`: a setup screen is open. Only then is the model looked up, because that contacts registry.ollama.ai.
export function useLocalAiSetup(row: ModelRow | undefined, active: boolean) {
  const model = row?.recommended.model;
  const option = row?.options.find(({ id }) => id === model);
  const name = (option?.label ?? model ?? "").replace(/\s*\(Ollama\)$/, "");
  // The full reason is in Settings › Models.
  const why = !name ? "" : `${name}${row?.recommended.low_memory ? ". May run slowly on this Mac." : ", recommended for this Mac."}`;
  const [check, setCheck] = useState<LocalModelCheck | null>(null);
  const [install, setInstall] = useState<LocalModelInstall | null>(null);
  const [tries, setTries] = useState(0);
  const [include, setInclude] = useState(false);
  const [failed, setFailed] = useState(false);
  const installing = install?.state === "downloading" || install?.state === "loading" || install?.state === "cancelling";

  // Read at the start, and again when any screen starts a download.
  useEffect(() => {
    let live = true;
    const read = () => { api.getLocalInstall().then((next) => { if (live) setInstall(next); }).catch(() => undefined); };
    read();
    window.addEventListener(LOCAL_AI_INSTALL_STARTED, read);
    return () => { live = false; window.removeEventListener(LOCAL_AI_INSTALL_STARTED, read); };
  }, []);

  const waiting = check?.ollama === "not_running" && tries < RECHECK_TRIES;
  useEffect(() => {
    if (!active || !model || (check && !waiting)) return;
    let live = true;
    const timer = window.setTimeout(() => {
      api.checkLocalModel(model).then((next) => { if (live) { setCheck(next); setTries((n) => n + 1); } })
        .catch(() => { if (live) setTries(RECHECK_TRIES); });
    }, check ? RECHECK_MS : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [active, model, check, waiting]);

  useEffect(() => {
    if (!installing) return;
    let live = true;
    const timer = window.setInterval(() => {
      api.getLocalInstall().then((next) => { if (live) setInstall(next); }).catch(() => undefined);
    }, 1000);
    return () => { live = false; window.clearInterval(timer); };
  }, [installing]);

  const installed = check?.installed === true || (install?.state === "ready" && install.model === model);
  const canDownload = Boolean(check?.can_download) && !installed && !installing;
  const bytes = check?.size_bytes;
  const size = bytes && bytes > 0 ? `${sizeGb(bytes)} GB` : "";
  const downloading = install?.state === "downloading";
  const percent = downloading && install.total > 0 ? Math.floor(install.completed / install.total * 100) : null;
  // The running install, whichever model it is. While it downloads, shorter than elsewhere: no size here.
  const progress = downloading ? `Downloading…${percent === null ? "" : ` ${percent}%`}` : installProgress(install);

  let status = "Checking…";
  if (installed) status = "Ready on this Mac";
  else if (installing) status = install!.model === model ? progress : `${install!.model} · ${progress}`;
  else if (install?.state === "failed" || failed) status = install?.message || FAILED;
  else if (check?.ollama === "not_running") {
    status = waiting ? "Local AI is starting…" : "Local AI is not available. You can add it later in Settings › Models.";
  } else if (check) status = check.can_download ? "Not downloaded" : check.message;
  else if (tries >= RECHECK_TRIES) status = "Not available";

  async function start() {
    if (!model) return;
    setFailed(false);
    try { setInstall(await api.installLocalModel(model)); } catch { setFailed(true); }
  }

  return {
    model, why, title: `Local AI model${size ? ` · ${size}` : ""}`, status, installed, installing,
    downloading, percent, progress, finished: install?.state === "ready",
    include, setInclude, start,
    // A failed or cancelled earlier attempt can be retried.
    canPick: canDownload && check?.ollama === "running",
  };
}
