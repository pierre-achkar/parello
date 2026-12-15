import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api";
import type { CleanupMode, DictationPreferences } from "../dictation/types";
import { isPreparationBusy, projectPreparation } from "../models/preparationState";
import type { ModelsOverview } from "../types";
import { AddOllamaModel } from "./AddOllamaModel";
import { Button } from "./ui/Button";

interface Props {
  onRetryCapabilities: () => Promise<void>;
  onPreferencesChanged?: (preferences: DictationPreferences) => void;
  onSpeechPreparationChanged?: () => void;
}

const ADD = "__add__";
const CLEANUP_HINTS: Record<CleanupMode, string> = {
  off: "Dictation is inserted exactly as recognised.",
  minimal: "Fixes punctuation and keeps every word. The cleaned copy goes to History.",
  polished: "Fixes grammar before inserting. If a number, negation, name or du/Sie changes, your own words are inserted.",
};

const message = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

export function machineSummary(machine: ModelsOverview["machine"]): string {
  return [
    machine.chip,
    machine.memory_gb !== null ? `${machine.memory_gb} GB memory` : null,
    machine.free_disk_gb !== null ? `${machine.free_disk_gb} GB free` : null,
  ].filter(Boolean).join(" · ");
}

export function ModelPicker({ onRetryCapabilities, onPreferencesChanged, onSpeechPreparationChanged }: Props) {
  const [overview, setOverview] = useState<ModelsOverview | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState("");
  const [adding, setAdding] = useState(false);
  const refreshCapabilities = useRef(onRetryCapabilities);
  refreshCapabilities.current = onRetryCapabilities;
  const lastTerminal = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.getModels();
      setOverview(next);
      setError("");
      const op = next.operation;
      if (op.request_id && !isPreparationBusy(op) && lastTerminal.current !== op.request_id) {
        lastTerminal.current = op.request_id;
        void refreshCapabilities.current().catch(() => undefined);
      }
    } catch (reason) {
      setError(message(reason, "Model status is unavailable."));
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
        if (!stopped) setError(message(reason, "Model download status is unavailable."));
      } finally {
        pending = false;
      }
    }, 1500);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [busy, load]);

  async function save(action: () => Promise<void>, fallback: string) {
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

  async function changeLocalModel(model: string) {
    await save(async () => {
      const next = await api.setModel("local_ai", model);
      setOverview(next);
      void refreshCapabilities.current().catch(() => undefined);
    }, "The Local AI model could not be saved.");
  }

  async function testLocal() {
    setTesting(true);
    setTestResult("Testing…");
    try {
      setTestResult((await api.testLocalModel()).message);
    } catch (reason) {
      setTestResult(message(reason, "The test could not run."));
    } finally {
      setTesting(false);
    }
  }

  if (!overview || !op) {
    return error
      ? <p className="list-caption is-error" role="alert">{error} <button type="button" className="list-btn is-plain" onClick={() => void load()}>Retry model status</button></p>
      : <p className="list-caption" role="status">Checking models…</p>;
  }

  const speechRow = overview.roles.find((row) => row.role === "dictation");
  const speech = speechRow?.options.find((option) => option.id === speechRow.effective.model);
  const active = busy && op.model === speech?.id;
  const failed = op.status === "failed" && op.model === speech?.id;
  const display = projectPreparation(op);
  const local = overview.roles.find((row) => row.role === "local_ai");
  const mode = local?.cleanup_mode ?? (local?.cleanup_enabled === false ? "off" : "minimal");

  return (
    <section aria-label="Models">
      <p className="list-caption sheet-intro">{machineSummary(overview.machine)}</p>
      {error && <p className="list-caption is-error" role="alert">{error}</p>}
      <div className="list-group">
        <div className="list-row" style={{ flexWrap: "wrap" }}>
          <div className="list-grow">
            <div className="list-title">Speech model · {speech?.label ?? "Parakeet TDT v3"}</div>
            <div className="list-sub">One download for dictation, live drafts, and final transcripts.</div>
            <div className="list-sub" role="status">
              {!speech?.runtime_available ? "Speech runtime not installed"
                : speech.ready ? `Ready on this Mac · ${speech.size_label}` : `Not downloaded · ${speech.size_label}`}
              {speech?.disk_warning ? ` — ${speech.disk_warning}` : ""}
            </div>
          </div>
          {speech?.runtime_available && !speech.ready && !active && (
            <Button variant="secondary" disabled={busy || saving} onClick={() => void save(async () => {
              const operation = await api.downloadModel("dictation");
              onSpeechPreparationChanged?.();
              setOverview((current) => current && { ...current, operation });
              if (!isPreparationBusy(operation)) await load();
            }, "The download could not start.")}>
              {failed || op.phase === "cancelled" ? "Retry download" : "Download"}
            </Button>
          )}
          {active && (
            <div className="list-sub" role="status" style={{ flexBasis: "100%" }}>
              {display.label} {display.fraction === null ? "" : `${Math.round(display.fraction * 100)}%`}
              {display.canCancel && op.request_id && <Button variant="ghost" disabled={saving} onClick={() => void save(async () => {
                if (op.request_id) await api.cancelModelPreparation(op.request_id);
                onSpeechPreparationChanged?.();
                await load();
              }, "The download could not be cancelled.")}>Cancel download</Button>}
            </div>
          )}
          {failed && op.error && <p className="list-caption is-error" role="alert">{op.error}</p>}
        </div>
        {overview.speaker_pack && <div className="list-row">
          <div className="list-grow">
            <div className="list-title">Speaker labels · pyannote Community-1</div>
            <div className="list-sub">Tells voices apart in recorded meetings.</div>
            <div className="list-sub" role="status">{{
              ready: "Installed",
              downloading: "Downloading…",
              missing: "Not downloaded",
              failed: "Download failed",
            }[overview.speaker_pack.status]}</div>
          </div>
        </div>}
        {local &&<div className="list-row" style={{ flexWrap: "wrap" }}>
          <div className="list-grow">
            <label className="list-title" htmlFor="model-local_ai">Local AI model</label>
            <div className="list-sub">Used for text polishing, Rewrites and briefs. Runs in Ollama on this Mac.</div>
            <div className="list-sub" role="status">{local.ready ? "Ready in Ollama"
              : local.runtime === "unreachable" ? "Ollama isn't running. Open Ollama, then check again."
              : local.model_status === "missing" ? `Not installed in Ollama. In Terminal run: ollama pull ${local.effective.model}`
              : local.status_error || "Managed in Ollama; Parello never downloads it."}</div>
            {testResult && <div className="list-sub" role="status">{testResult}</div>}
            <div className="list-sub" style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
              <label htmlFor="cleanup-mode">Dictation cleanup</label>
              <select id="cleanup-mode" disabled={saving} value={mode} onChange={(event) => {
                const cleanup_mode = event.currentTarget.value as CleanupMode;
                void save(async () => {
                  onPreferencesChanged?.(await api.updateDictationPreferences({ cleanup_mode }));
                  await load();
                }, "Cleanup could not be changed.");
              }}>
                <option value="off">Off</option><option value="minimal">Minimal</option><option value="polished">Polished</option>
              </select>
            </div>
            <div className="list-sub">{CLEANUP_HINTS[mode]}</div>
          </div>
          {/* Remount on open/close: WebKit keeps "Add model…" selected internally, so a second pick fires no change. */}
          <select key={String(adding)} id="model-local_ai" disabled={saving} value={local.selected?.model ?? ""}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === ADD) setAdding(true);
              else void changeLocalModel(value);
            }}>
            <option value="">Recommended — {local.options.find((option) => option.id === local.recommended.model)?.label ?? local.recommended.model}</option>
            {local.options.filter((option) => option.id !== local.recommended.model).map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
            <option disabled>──────────</option>
            <option value={ADD}>Add model…</option>
          </select>
          {local.ready
            ? <Button variant="secondary" disabled={testing} onClick={() => void testLocal()}>Test</Button>
            : <button type="button" className="list-btn is-plain" onClick={() => void load()}>Check Again</button>}
        </div>}
      </div>
      {adding && <AddOllamaModel open onClose={() => setAdding(false)} onInstalled={() => {
        setAdding(false);
        void load();
        void refreshCapabilities.current().catch(() => undefined);
      }} />}
    </section>
  );
}
