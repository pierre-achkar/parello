import { useEffect, useState } from "react";

import { api } from "../api";
import { Button } from "./ui/Button";
import { Switch } from "./ui/Switch";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities, ModelPreparation } from "../types";
import { isPreparationBusy, projectPreparation } from "../models/preparationState";

interface Props {
  preferences: DictationPreferences;
  capabilities: DictationCapabilities | null;
  capabilitiesError?: string;
  onRetryCapabilities: () => Promise<void>;
  onPreferencesChanged: (preferences: DictationPreferences) => void;
  onCapabilitiesChanged: (capabilities: DictationCapabilities | null) => void;
  /** Settings sheet wording: the switch is "Text cleanup" instead of the Transforms page's label. */
  inSettings?: boolean;
}

function modelSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "—";
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

function backendName(backend: string | null): string {
  switch (backend) {
    case "parakeet": return "Parakeet";
    default: return "No compatible model";
  }
}

export function LocalModelSettings({
  preferences, capabilities, capabilitiesError = "", onRetryCapabilities, onPreferencesChanged, onCapabilitiesChanged,
  inSettings = false,
}: Props) {
  const [modelDraft, setModelDraft] = useState(preferences.local_model);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [preparationStatusChecked, setPreparationStatusChecked] = useState(false);
  const [speechDownload, setSpeechDownload] = useState<ModelPreparation>({
    status: "idle", backend: null, model: null, error: null,
  });
  const speechProgress = projectPreparation(speechDownload);
  const sharedMeetingPreparation = speechProgress.busy
    && (speechDownload.role === "live" || speechDownload.role === "final");

  useEffect(() => setModelDraft(preferences.local_model), [preferences.local_model]);

  useEffect(() => {
    let active = true;
    api.getDictationModelDownload()
      .then((next) => {
        if (!active) return;
        setSpeechDownload(next);
        setPreparationStatusChecked(true);
      })
      .catch(() => {
        if (active) setPreparationStatusChecked(true);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isPreparationBusy(speechDownload)) return;
    let active = true;
    let timer = 0;
    const poll = async () => {
      try {
        const next = await api.getDictationModelDownload();
        if (!active) return;
        setSpeechDownload(next);
        if (next.status === "ready" || next.status === "failed" || next.phase === "cancelled") {
          await onRetryCapabilities();
        } else if (isPreparationBusy(next)) timer = window.setTimeout(() => void poll(), 1500);
      } catch {
        if (active) setSpeechDownload({
          ...speechDownload,
          status: "failed",
          phase: "failed",
          error: "Model download status is unavailable. Reopen Settings to check again.",
        });
      }
    };
    timer = window.setTimeout(() => void poll(), 1200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [speechDownload.status, speechDownload.phase, speechDownload.request_id, onRetryCapabilities]);

  async function downloadSpeechModel() {
    if (!stt?.backend) return;
    setError("");
    setSpeechDownload({ ...speechDownload, status: "downloading", error: null });
    try {
      const next = await api.downloadModel("dictation");
      setSpeechDownload(next);
      if (next.status === "ready" || next.status === "failed") await onRetryCapabilities();
    } catch (reason) {
      setSpeechDownload({
        ...speechDownload,
        status: "failed",
        phase: "failed",
        error: reason instanceof Error ? reason.message : "Speech model download could not start.",
      });
    }
  }

  async function cancelSpeechModel() {
    if (!speechDownload.request_id) return;
    try {
      const next = await api.cancelModelPreparation(speechDownload.request_id);
      setSpeechDownload(next);
      await onRetryCapabilities();
    } catch (reason) {
      setSpeechDownload({
        ...speechDownload,
        error: reason instanceof Error ? reason.message : "Speech model preparation could not be cancelled.",
      });
    }
  }

  async function updatePreference(patch: Partial<DictationPreferences>) {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const next = await api.updateDictationPreferences(patch);
      onPreferencesChanged(next);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Dictation settings could not be saved.");
      if ("local_model" in patch) setModelDraft(preferences.local_model);
      setSaving(false);
      return;
    }

    const verifiesModel = "local_model" in patch;
    if (verifiesModel) {
      setChecking(true);
      onCapabilitiesChanged(null);
    }
    try {
      await onRetryCapabilities();
    } catch {
      if (verifiesModel) {
        setError("Settings were saved, but local model status could not be checked.");
      }
    } finally {
      if (verifiesModel) {
        setChecking(false);
      }
    }
    setSaving(false);
  }

  const cleanup = capabilities?.cleanup;
  const toggleLabel = inSettings ? "Text cleanup" : "Automatically apply selected rewrite";
  const stt = capabilities?.stt;
  const status = checking || (!capabilities && !capabilitiesError && !error)
    ? "checking"
    : stt?.status === "ready" && stt.language_compatible && cleanup?.status === "ready"
      ? "ready"
      : "unavailable";

  return (
    <section className="transform-model-card" aria-labelledby="transform-model-heading">
      <div className="transform-model-card__head">
        <div>
          <p className="transform-eyebrow">LOCAL INFERENCE</p>
          <h2 id="transform-model-heading">Speech and cleanup models</h2>
        </div>
        <span className={`transform-state transform-state--${status}`}>
          <span aria-hidden="true" />
          {status === "checking" ? "Checking…" : status === "ready" ? "Ready" : "Needs setup"}
        </span>
      </div>

      <div className="transform-model-grid">
        <div className="transform-model-block">
          <p className="transform-model-block__label">Speech recognition</p>
          <strong>{stt ? backendName(stt.backend) : capabilitiesError ? "Model status unavailable" : "Checking local models…"}</strong>
          <p>{stt ? `${stt.language === "auto" ? "Automatic language" : stt.language} · ${stt.profile}` : ""}</p>
          {stt?.status === "unavailable" && stt.error && (
            <p className="transform-inline-warning" role="status">{stt.error}</p>
          )}
          {stt?.status === "ready" && !stt.language_compatible && (
            <p className="transform-inline-warning" role="status">
              The selected speech model may not support this language.
            </p>
          )}
          {stt?.status === "unavailable" && stt.backend && (
            <div className="transform-speech-download">
              <Button variant="secondary" disabled={speechProgress.busy || !preparationStatusChecked} onClick={() => void downloadSpeechModel()}>
                {!preparationStatusChecked ? "Checking model preparation…"
                  : sharedMeetingPreparation ? "Meeting speech model preparing…"
                  : speechProgress.canRetry ? "Retry speech model preparation" : "Download speech model"}
              </Button>
              {speechProgress.busy && sharedMeetingPreparation && (
                <p className="transform-help" role="status">
                  The meeting model is preparing in Settings Models, where its shared progress and cancel control are shown.
                </p>
              )}
              {speechProgress.busy && !sharedMeetingPreparation && <p className="transform-help" role="status">
                {speechProgress.label} {speechProgress.fraction === null ? "Download size is not available yet." : `${Math.round(speechProgress.fraction * 100)}% downloaded.`}
                {speechProgress.canCancel && <Button variant="ghost" onClick={() => void cancelSpeechModel()}>Cancel model preparation</Button>}
              </p>}
              {speechDownload.status === "failed" && <p className="transform-inline-warning" role="alert">{speechDownload.error}</p>}
              {speechDownload.phase === "cancelled" && <p className="transform-help" role="status">Model preparation was cancelled. Retry when ready.</p>}
            </div>
          )}
        </div>

        <div className="transform-model-block">
          <p className="transform-model-block__label">Local cleanup model</p>
          <label className="transform-sr-only" htmlFor="dictation-local-model">Ollama model</label>
          <div className="transform-model-input-row">
            <input
              id="dictation-local-model"
              type="text"
              value={modelDraft}
              onChange={(event) => { setModelDraft(event.target.value); setSaved(false); }}
              aria-describedby="dictation-model-help"
            />
            <Button
              variant="secondary"
              disabled={saving || !modelDraft.trim() || modelDraft.trim() === preferences.local_model}
              onClick={() => void updatePreference({ local_model: modelDraft.trim() })}
            >
              {checking ? "Checking…" : "Save model"}
            </Button>
          </div>
          <p id="dictation-model-help" className="transform-help">
            Use an Ollama model already installed on this device. Parello never downloads one silently.
          </p>
          {cleanup?.status === "ready" && (
            <dl className="transform-model-facts">
              <div><dt>Model weights</dt><dd>{modelSize(cleanup.size_bytes)} on disk</dd></div>
              {cleanup.context_length && (
                <div><dt>Context window</dt><dd>{cleanup.context_length.toLocaleString()} tokens</dd></div>
              )}
            </dl>
          )}
          {status === "unavailable" && cleanup?.error && (
            <p className="transform-inline-warning" role="status">{cleanup.error}</p>
          )}
          {checking && <p className="transform-help" role="status">Verifying the model through local Ollama…</p>}
          {cleanup?.latency_profile ? (
            <div className="transform-latency" aria-label="Local cleanup latency profile">
              <span>{cleanup.latency_profile.label}</span>
              <strong>
                0.9 s · 10 sec <i> / </i>1.9 s · 30 sec <i> / </i>7.2 s · 2 min
              </strong>
              <small>{cleanup.latency_profile.note}</small>
            </div>
          ) : cleanup?.status === "ready" && (
            <p className="transform-help">No latency measurements are available for this model yet.</p>
          )}
          {cleanup?.memory_profile && (
            <div className="transform-latency" aria-label="Measured local memory profile">
              <span>{cleanup.memory_profile.label} · {cleanup.memory_profile.hardware}</span>
              <strong>{cleanup.memory_profile.combined_rss}</strong>
              <small>{cleanup.memory_profile.note}</small>
            </div>
          )}
        </div>
      </div>

      {!capabilities && capabilitiesError && (
        <div className="transform-inline-warning" role="alert">
          {capabilitiesError} <Button variant="ghost" onClick={() => void onRetryCapabilities()}>Retry model status</Button>
        </div>
      )}

      <div className="transform-auto-apply">
        <div>
          <strong>{toggleLabel}</strong>
          <p>
            {preferences.cleanup_enabled
              ? cleanup?.status === "unavailable"
                ? "If local cleanup is unavailable, dictation still returns the original transcript with a warning."
                : "Clean up each dictated transcript using the selected local prompt."
              : "Dictation returns the original speech transcript without cleanup."}
          </p>
        </div>
        <Switch
          id="auto-apply-transform"
          label={toggleLabel}
          checked={preferences.cleanup_enabled}
          disabled={saving}
          onChange={(cleanup_enabled) => void updatePreference({ cleanup_enabled })}
        />
      </div>

      {inSettings && <p className="list-caption">Without cleanup, you still get the raw local transcript.</p>}
      {error && <p className="transform-error" role="alert">{error}</p>}
      {saved && !error && <p className="transform-save-status" role="status">Dictation settings saved.</p>}
    </section>
  );
}
