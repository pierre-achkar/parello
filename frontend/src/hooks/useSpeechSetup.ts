import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api";
import { isPreparationBusy, projectPreparation } from "../models/preparationState";
import type { ModelPreparation, ModelsOverview, SpeakerPack } from "../types";

function speechOption(overview: ModelsOverview | null) {
  const row = overview?.roles.find(({ role }) => role === "dictation");
  return row?.options.find(({ id }) => id === row.effective.model);
}

function missingPreparedFiles(overview: ModelsOverview | null) {
  return overview?.operation.status === "ready" && speechOption(overview)?.ready === false;
}

export function useSpeechSetup(onChanged: () => void) {
  const [overview, setOverview] = useState<ModelsOverview | null>(null);
  const [statusError, setStatusError] = useState("");
  const [actionError, setActionError] = useState("");
  const [acting, setActing] = useState(false);
  const [speakers, setSpeakers] = useState<SpeakerPack>();
  const [speakerRequest, setSpeakerRequest] = useState(false);
  const request = useRef(0);
  const action = useRef(false);
  const speakerAction = useRef(false);
  const lastTerminal = useRef<string | null>(null);
  const option = speechOption(overview);
  const operation = overview?.operation;
  const busy = isPreparationBusy(operation);

  const read = useCallback(async (id: number) => {
    try {
      let result = await api.getModels();
      // The overview can sample the cache just before preparation publishes
      // completion. Verify the cache again before offering another download.
      if (id === request.current && missingPreparedFiles(result)) result = await api.getModels();
      if (id !== request.current) return;
      setOverview(result);
      setSpeakers((current) => speakerAction.current || current?.status === "downloading"
        ? current : result.speaker_pack ?? current);
      setStatusError("");
      const op = result.operation;
      if (op.request_id && !isPreparationBusy(op) && lastTerminal.current !== op.request_id) {
        lastTerminal.current = op.request_id;
        onChanged();
      }
    } catch (reason) {
      if (id === request.current) setStatusError(reason instanceof Error ? reason.message : "The speech model could not be checked.");
    }
  }, [onChanged]);

  const reload = useCallback(() => {
    if (!action.current) void read(++request.current);
  }, [read]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!busy || acting) return;
    let stopped = false;
    let timer: number;
    const poll = async () => {
      if (!action.current) {
        const id = ++request.current;
        try {
          const progress = await api.getDictationModelDownload();
          if (!stopped && id === request.current) {
            if (isPreparationBusy(progress)) {
              setOverview((current) => current && { ...current, operation: progress });
              setStatusError("");
            } else {
              // Read readiness after observing that preparation has stopped.
              await read(id);
            }
          }
        } catch (reason) {
          if (!stopped && id === request.current) {
            setStatusError(reason instanceof Error ? reason.message : "The speech model could not be checked.");
          }
        }
      }
      if (!stopped) timer = window.setTimeout(poll, 1500);
    };
    timer = window.setTimeout(poll, 1500);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [busy, acting, read]);

  const speakerDownloading = speakers?.status === "downloading";
  useEffect(() => {
    if (!speakerDownloading) return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const next = await api.getSpeakerPack();
        if (!active) return;
        if (next.status !== "downloading") {
          setSpeakers(next);
          if (next.status === "ready") onChanged();
          return;
        }
      } catch {
        // A temporary connection failure does not stop the backend download.
      }
      if (active) timer = window.setTimeout(poll, 1500);
    };
    timer = window.setTimeout(poll, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [speakerDownloading, onChanged]);

  async function downloadSpeakers() {
    if (speakerDownloading || speakerAction.current) return;
    speakerAction.current = true;
    setSpeakerRequest(true);
    try {
      const next = await api.downloadSpeakerPack();
      setSpeakers(next);
      if (next.status === "ready") onChanged();
    } catch {
      setSpeakers({ status: "failed" });
    } finally {
      speakerAction.current = false;
      setSpeakerRequest(false);
    }
  }

  async function perform(run: () => Promise<ModelPreparation>, fallback: string) {
    if (action.current) return;
    action.current = true;
    const id = ++request.current;
    setActing(true);
    setActionError("");
    try {
      const result = await run();
      if (isPreparationBusy(result)) setOverview((current) => current && { ...current, operation: result });
      else await read(id);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : fallback);
    } finally {
      action.current = false;
      setActing(false);
    }
  }

  const display = operation ? projectPreparation(operation) : null;
  const requestID = operation?.request_id;
  const ready = option?.ready === true;
  // The person's own cancel is no failure.
  const retry = !ready && ((display?.canRetry === true && operation?.phase !== "cancelled") || missingPreparedFiles(overview) || Boolean(actionError));
  const fraction = busy ? display?.fraction ?? null : null;
  let status = "Checking…";
  if (ready) status = "Ready on this Mac";
  else if (missingPreparedFiles(overview)) status = "Downloaded files are missing";
  else if (busy) {
    status = operation?.phase === "downloading" ? "Downloading the speech model…" : display?.label ?? "Getting the speech model ready…";
  } else if (operation?.phase === "cancelled") status = "Download cancelled";
  else if (operation?.status === "failed") status = /interrupt/i.test(operation.error ?? "") ? "Download interrupted" : "Download failed";
  else if (option) status = option.runtime_available ? "Not downloaded" : "Not available";
  else if (statusError) status = "Could not be checked";

  return {
    option, localAi: overview?.roles.find(({ role }) => role === "local_ai"), ready, retry, busy, cancelling: busy && operation?.phase === "cancelling", acting, fraction, status, reload, statusError,
    speakers, speakerRequest, downloadSpeakers,
    error: actionError || statusError || (!ready && !busy && operation?.status === "failed" ? operation.error ?? "Try the download again." : ""),
    download: () => perform(() => api.downloadModel("dictation"), "The download could not start."),
    cancel: display?.canCancel && requestID
      ? () => perform(() => api.cancelModelPreparation(requestID), "The download could not be cancelled.")
      : null,
  };
}

export type SpeechSetup = ReturnType<typeof useSpeechSetup>;
