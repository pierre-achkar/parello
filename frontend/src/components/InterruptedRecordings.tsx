import { useEffect, useRef, useState } from "react";

import { api } from "../api";
import { dateAndTime, formatCaptureGap } from "../format";
import type { Job, LiveRecovery } from "../types";
import { ignoreRepeat } from "./ui/Toast";

interface Props {
  refreshToken: number;
  /** A recording or transcription is running, and recovery has to wait for it. */
  busy?: boolean;
  onRecovered: (job: Job) => void;
}

export function InterruptedRecordings({ refreshToken, busy = false, onRecovered }: Props) {
  const [sessions, setSessions] = useState<LiveRecovery[]>([]);
  const [loadingID, setLoadingID] = useState<string | null>(null);
  const [confirmDiscardID, setConfirmDiscardID] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    void api.listLiveRecoveries()
      .then((rows) => { if (current) setSessions(rows); })
      .catch((reason) => { if (current) setError(reason instanceof Error ? reason.message : "Parello could not look for interrupted recordings."); });
    return () => { current = false; };
  }, [refreshToken]);

  // "Wait for current transcription work…" is over when that work is.
  const waiting = useRef(false);
  useEffect(() => {
    if (busy || !waiting.current) return;
    waiting.current = false;
    setError("");
  }, [busy]);

  async function recover(session: LiveRecovery) {
    setLoadingID(session.id);
    setConfirmDiscardID(null);
    setError("");
    try {
      const job = await api.recoverLiveSession(session.id);
      setSessions((current) => current.filter((item) => item.id !== session.id));
      onRecovered(job);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The saved recording could not be recovered.");
      waiting.current = busy;
    } finally {
      setLoadingID(null);
    }
  }

  async function discard(session: LiveRecovery) {
    setLoadingID(session.id);
    setError("");
    try {
      await api.discardLiveRecovery(session.id);
      setSessions((current) => current.filter((item) => item.id !== session.id));
      setConfirmDiscardID(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The recording could not be deleted.");
    } finally {
      setLoadingID(null);
    }
  }

  function discardAction(session: LiveRecovery, requiresConfirmation: boolean) {
    if (confirmDiscardID === session.id) {
      return (
        <div className="recovery-confirmation" role="group" aria-label="Confirm delete">
          <span>This deletes the recording and its audio for good.</span>
          <button className="btn-danger" type="button" autoFocus onKeyDown={ignoreRepeat} disabled={loadingID !== null} onClick={() => void discard(session)}>
            {loadingID === session.id ? "Deleting…" : "Delete"}
          </button>
          <button className="btn ghost sm" type="button" disabled={loadingID !== null} onClick={() => setConfirmDiscardID(null)}>
            Cancel
          </button>
        </div>
      );
    }

    return (
      <button
        className="btn ghost sm"
        type="button"
        disabled={loadingID !== null || confirmDiscardID !== null}
        onClick={() => requiresConfirmation
          ? setConfirmDiscardID(session.id)
          : void discard(session)}
      >
        {loadingID === session.id ? "Deleting…" : "Delete recording"}
      </button>
    );
  }

  if (!sessions.length) {
    return error ? <p className="recovery-error" role="alert">{error}</p> : null;
  }

  const unreadable = sessions.every((session) => session.status === "unreadable");
  return (
    <section className="recovery-notice" role="status" aria-label="Interrupted recordings">
      <div className="recovery-copy">
        <strong>{unreadable ? "A recording needs attention"
          : sessions.length > 1 ? "Some recordings were interrupted" : "A recording was interrupted"}</strong>
        {!unreadable && <span>Everything recorded until then is saved on this Mac.{" "}
          {sessions.length > 1 ? "Recover them to get the transcripts." : "Recover it to get the transcript."}</span>}
      </div>
      {sessions.map((session) => {
        if (session.status === "unreadable") {
          return (
            <div className="recovery-row" key={session.id}>
              <span role="alert">This recording could not be read. Its audio is still on this Mac.</span>
              {discardAction(session, true)}
            </div>
          );
        }
        const chunks = session.sources.reduce((sum, source) => sum + source.committed_chunks, 0);
        const gapCount = session.gaps.length;
        const sourceLabels = new Map(session.sources.map((source) => [source.id, source.label]));
        return (
          <div className="recovery-row" key={session.id}>
            <span>
              {[session.created_at && dateAndTime(Date.parse(session.created_at)),
                !chunks ? "nothing was recorded" : gapCount > 0 && "part of the audio may be missing"].filter(Boolean).join(" · ")}
            </span>
            {gapCount > 0 && (
              <details>
                <summary>Show what is missing</summary>
                <ul>
                  {session.gaps.map((gap, index) => (
                    <li key={`${gap.source_id || "source"}-${index}`}>
                      {formatCaptureGap(gap, gap.source_id ? sourceLabels.get(gap.source_id) : undefined)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="recovery-actions">
              <button className="btn sm" type="button" disabled={loadingID !== null || confirmDiscardID !== null} onClick={() => void recover(session)}>
                {loadingID === session.id ? "Recovering…" : "Recover recording"}
              </button>
              {session.status === "interrupted" && discardAction(session, chunks > 0)}
            </div>
          </div>
        );
      })}
      {error && <span className="recovery-error" role="alert">{error}</span>}
    </section>
  );
}
