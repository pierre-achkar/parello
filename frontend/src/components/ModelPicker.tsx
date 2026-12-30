import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api";
import type { CleanupMode, DictationPreferences } from "../dictation/types";
import { SPEECH_UNAVAILABLE } from "../format";
import { useLocalAiDownload } from "../hooks/useLocalAiDownload";
import { useRecheck } from "../hooks/useRecheck";
import { isPreparationBusy, KEEP_RUNNING, projectPreparation } from "../models/preparationState";
import type { ModelsOverview, SpeakerPack } from "../types";
import { AddOllamaModel, VERDICT } from "./AddOllamaModel";
import { NotEnoughSpace } from "./NotEnoughSpace";
import { Button } from "./ui/Button";
import { toast } from "./ui/Toast";

export interface ModelPickerProps {
  onRetryCapabilities: () => Promise<void>;
  onPreferencesChanged?: (preferences: DictationPreferences) => void;
  onSpeechPreparationChanged?: () => void;
  /** The speech model may not know the language dictation is set to. */
  languageUnsupported?: boolean;
  /** The app follows this download; without it there is no speaker labels row. */
  speakers?: { status: SpeakerPack["status"]; download: () => void };
}

const ADD = "__add__";
const CLEANUP_HINTS: Record<CleanupMode, string> = {
  off: "Dictation is inserted exactly as recognized.",
  minimal: "Fixes punctuation and keeps every word. The cleaned copy goes to History.",
  polished: "Fixes grammar before inserting. If a number, negation, name or du/Sie changes, your own words are inserted.",
};

const message = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

export function machineSummary(machine: ModelsOverview["machine"]): string {
  return [
    machine.chip,
    machine.memory_gb !== null ? `${machine.memory_gb} GB memory` : null,
    machine.free_disk_gb !== null ? `${machine.free_disk_gb} GB free disk space` : null,
  ].filter(Boolean).join(" · ");
}

export function ModelPicker({ onRetryCapabilities, onPreferencesChanged, onSpeechPreparationChanged, languageUnsupported, speakers }: ModelPickerProps) {
  const [overview, setOverview] = useState<ModelsOverview | null>(null);
  /** Why the models could not be read; `error` is an action that failed and stays until the next one. */
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const [adding, setAdding] = useState(false);
  const refreshCapabilities = useRef(onRetryCapabilities);
  refreshCapabilities.current = onRetryCapabilities;
  const lastTerminal = useRef<string | null>(null);
  /** Only the newest read counts; one that started before a change would undo it on screen. */
  const reads = useRef(0);

  const load = useCallback(async () => {
    const read = ++reads.current;
    try {
      const next = await api.getModels();
      if (read !== reads.current) return;
      setOverview(next);
      setStatusError("");
      const op = next.operation;
      if (op.request_id && !isPreparationBusy(op) && lastTerminal.current !== op.request_id) {
        lastTerminal.current = op.request_id;
        void refreshCapabilities.current().catch(() => undefined);
      }
    } catch (reason) {
      if (read === reads.current) setStatusError(message(reason, "Model status is unavailable."));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const op = overview?.operation;
  const busy = op ? isPreparationBusy(op) : false;
  useEffect(() => {
    if (!busy) return;
    let stopped = false;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending) return;
      pending = true;
      try {
        const operation = await api.getDictationModelDownload();
        if (!stopped) {
          if (isPreparationBusy(operation)) setOverview((current) => current && { ...current, operation });
          else await load();
        }
      } catch (reason) {
        if (!stopped) setStatusError(message(reason, "Model download status is unavailable."));
      } finally {
        pending = false;
      }
    }, 1500);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [busy, load]);

  const speechRow = overview?.roles.find((row) => row.role === "dictation");
  const speech = speechRow?.options.find((option) => option.id === speechRow.effective.model);
  const local = overview?.roles.find((row) => row.role === "local_ai");
  const full = !!speech?.disk_warning && !speech.ready && !busy;
  useRecheck(!saving && !testing && !adding && (full || Boolean(statusError) || (local !== undefined && !local.ready)), load);

  function installed() {
    void load();
    void refreshCapabilities.current().catch(() => undefined);
  }
  const download = useLocalAiDownload(local?.effective.model, installed, local?.model_status === "missing");

  async function save(action: () => Promise<void>, fallback: string) {
    reads.current += 1;
    setError("");
    setSaving(true);
    try {
      await action();
    } catch (reason) {
      setError(message(reason, fallback));
    } finally {
      setSaving(false);
    }
  }

  const localOption = local?.options.find((option) => option.id === local.effective.model);
  const localName = (localOption?.label ?? local?.effective.model ?? "")
    .replace(/\s*\(Ollama\)$/, "");

  async function changeLocalModel(model: string) {
    await save(async () => {
      setTestResult("");
      const next = await api.setModel("local_ai", model);
      reads.current += 1;
      setOverview(next);
      void refreshCapabilities.current().catch(() => undefined);
    }, "The Local AI model could not be saved.");
  }

  async function testLocal() {
    setTesting(true);
    setTestResult("Sending a short test prompt…");
    try {
      const result = await api.testLocalModel();
      const took = `answered in ${(result.elapsed_ms / 1000).toFixed(1)} s`;
      setTestResult(result.ok ? `Ready on this Mac · ${took}` : result.message);
      if (result.ok) toast(`${localName} ${took}`);
    } catch (reason) {
      setTestResult(message(reason, "The test could not run."));
    } finally {
      setTesting(false);
    }
  }

  async function lookAgain() {
    setTestResult("");
    setTesting(true);
    await load();
    setTesting(false);
  }

  if (!overview || !op) {
    return statusError
      ? <p className="list-caption is-error" role="alert">{statusError} <button type="button" className="list-btn is-plain" onClick={() => void load()}>Try again</button></p>
      : <p className="list-caption" role="status">Checking models…</p>;
  }

  const active = busy && op.model === speech?.id;
  const failed = op.status === "failed" && op.model === speech?.id;
  const display = projectPreparation(op);
  const offline = !download.busy && local?.runtime === "unreachable" && !local.ready;
  const missing = !local?.ready && !offline && local?.model_status === "missing";
  const mode = local?.cleanup_mode ?? (local?.cleanup_enabled === false ? "off" : "minimal");
  const localSize = download.size ?? localOption?.size_label;
  const isRecommended = local?.effective.model === local?.recommended.model;
  const heavy = localOption?.fit === "tight" || localOption?.fit === "too_large" ? VERDICT[localOption.fit] : null;
  const tooLarge = localOption?.fit === "too_large";
  const note = isRecommended ? local?.recommended.reason : heavy;
  const warnNote = isRecommended ? local?.recommended.low_memory : true;

  return (
    <section aria-label="Models">
      <p className="list-caption sheet-intro">{machineSummary(overview.machine)}</p>
      {(error || statusError) && <p className="list-caption is-error" role="alert">{error || statusError}</p>}
      {full && <NotEnoughSpace model={speech.label}>{speech.disk_warning!}</NotEnoughSpace>}
      <div className="list-group">
        <div className="list-row" style={{ flexWrap: "wrap" }}>
          <div className="list-grow">
            <div className="list-title">Speech model · {speech?.label ?? "Parakeet TDT v3"}</div>
            <div className="list-sub">Needed to write down meetings and type what you dictate.</div>
            {!active && (
              <div className="list-sub" role="status">
                {!speech?.runtime_available ? SPEECH_UNAVAILABLE
                  : speech.ready ? `Ready on this Mac · ${speech.size_label}` : `Not downloaded · ${speech.size_label}`}
              </div>
            )}
            {languageUnsupported && (
              <div className="list-sub is-warn" role="status">
                This model may not support your dictation language. Choose another language on the Dictation screen.
              </div>
            )}
          </div>
          {speech?.runtime_available && !speech.ready && !active && (
            <button type="button" className="list-btn" disabled={busy || saving} onClick={() => void save(async () => {
              const operation = await api.downloadModel("dictation");
              onSpeechPreparationChanged?.();
              setOverview((current) => current && { ...current, operation });
              if (!isPreparationBusy(operation)) await load();
            }, "The download could not start.")}>
              {failed ? "Retry download" : "Download"}
            </button>
          )}
          {active && (
            <div className="list-sub" role="status" style={{ flexBasis: "100%" }}>
              {display.label} {display.fraction === null ? "" : `${Math.floor(display.fraction * 100)}%`}
              {display.canCancel && op.request_id && <Button variant="ghost" disabled={saving} onClick={() => void save(async () => {
                if (op.request_id) await api.cancelModelPreparation(op.request_id);
                onSpeechPreparationChanged?.();
                await load();
              }, "The download could not be cancelled.")}>Cancel download</Button>}
              <div className="list-sub">{KEEP_RUNNING}</div>
            </div>
          )}
          {failed && op.error && <p className="list-caption is-error" role="alert">{op.error}</p>}
        </div>
        {speakers && <div className="list-row" tabIndex={-1}>
          <div className="list-grow">
            <div className="list-title">Speaker labels · pyannote Community-1</div>
            <div className="list-sub">Shows who said what in a meeting.</div>
            <div className="list-sub" role="status">{{
              ready: "Ready on this Mac",
              downloading: "Downloading…",
              missing: "Not downloaded · 33 MB",
              failed: "Download failed. Press Download to try again.",
            }[speakers.status]}</div>
            {speakers.status === "downloading" && <div className="list-sub">{KEEP_RUNNING}</div>}
          </div>
          {(speakers.status === "missing" || speakers.status === "failed") && (
            <button type="button" className="list-btn" aria-label="Download speaker labels" onClick={(event) => {
              // The button goes away; keep the focus in its row.
              event.currentTarget.closest<HTMLElement>(".list-row")?.focus();
              speakers.download();
            }}>Download</button>
          )}
        </div>}
        {local &&<div className="list-row" style={{ flexWrap: "wrap" }}>
          {/* The controls go on their own line, so a long model name has room. */}
          <div className="list-grow" style={{ flexBasis: "100%" }}>
            <label className="list-title" htmlFor="model-local_ai">Local AI model{offline && ` · ${localName}`}</label>
            <div className="list-sub">Writes meeting summaries (briefs), polishes transcripts and cleans up dictation. Runs on this Mac with Ollama.</div>
            <div className="list-sub" role="status">{download.busy ? `${download.other ? `${download.other} · ` : ""}${download.progress}`
              : local.ready ? testResult || "Ready on this Mac"
              : offline ? "Local AI isn’t running right now."
              : missing ? `Not downloaded${localSize ? ` · ${localSize}` : ""}`
              : local.status_error || "Parello couldn’t check this model."}</div>
            {/* Only while bytes arrive: quitting while it cancels or loads loses nothing. */}
            {download.canCancel && <div className="list-sub">{KEEP_RUNNING}</div>}
          </div>
          {offline && <span className="pill pill--warn">Not running</span>}
          {/* Remount on open/close: WebKit keeps "Add model…" selected internally, so a second pick fires no change. */}
          <select key={String(adding)} id="model-local_ai" style={{ flex: 1, maxWidth: "none" }} disabled={saving || download.busy} value={local.selected?.model ?? ""}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === ADD) setAdding(true);
              else void changeLocalModel(value);
            }}>
            <option value="">{local.recommended.low_memory ? "" : "Recommended — "}{local.options.find((option) => option.id === local.recommended.model)?.label ?? local.recommended.model}</option>
            {local.options.filter((option) => option.id !== local.recommended.model).map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
            <option disabled>──────────</option>
            <option value={ADD}>Add model…</option>
          </select>
          {download.busy
            ? download.canCancel && <Button variant="ghost" onClick={() => void download.cancel()}>Cancel download</Button>
            : local.ready
            ? <button type="button" className="list-btn" disabled={testing} onClick={() => void testLocal()}>
                {testing && <span className="spin" />}{testing ? "Testing…" : "Test"}
              </button>
            : offline
            ? <button type="button" className="fb-btn" style={{ color: "var(--flow-accent-text)" }} disabled={testing}
                onClick={() => void lookAgain()}>{testing ? "Testing…" : "Test again"}</button>
            : missing
            ? <button type="button" className="list-btn" disabled={saving || tooLarge} title={tooLarge ? VERDICT.too_large : undefined} onClick={() => void download.start()}>{download.again ? "Retry download" : "Download"}</button>
            : <button type="button" className="list-btn is-plain" onClick={() => void load()}>Check again</button>}
          {note && <div className={`list-sub${warnNote ? " is-warn" : ""}`} style={{ flexBasis: "100%" }}>{note}</div>}
          {download.error && <p className="list-caption is-error" role="alert">{download.error}</p>}
        </div>}
        {local && <div className="list-row">
          <div className="list-grow">
            <label className="list-title" htmlFor="cleanup-mode">Dictation cleanup</label>
            <div className="list-sub">{CLEANUP_HINTS[mode]}</div>
            {mode !== "off" && missing && (
              <div className="list-sub is-warn" role="status">Cleanup needs the local AI model. Until it is downloaded, dictation is inserted exactly as recognized.</div>
            )}
          </div>
          <select id="cleanup-mode" disabled={saving} value={mode} onChange={(event) => {
            const cleanup_mode = event.currentTarget.value as CleanupMode;
            void save(async () => {
              onPreferencesChanged?.(await api.updateDictationPreferences({ cleanup_mode }));
              await load();
            }, "Cleanup could not be changed.");
          }}>
            <option value="off">Off</option><option value="minimal">Minimal</option><option value="polished">Polished</option>
          </select>
        </div>}
      </div>
      {adding && <AddOllamaModel open onClose={() => {
        setAdding(false);
        void download.refresh();   // a download started there keeps running
      }} onInstalled={() => {
        setAdding(false);
        installed();
      }} />}
    </section>
  );
}
