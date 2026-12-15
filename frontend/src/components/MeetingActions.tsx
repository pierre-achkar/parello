import { useRef, useState, type DragEvent } from "react";

import { api } from "../api";
import { blockedReason, shortModel } from "../format";
import { LanguageSelect } from "./LanguageSelect";
import { UploadIcon } from "../icons";
import type { Capabilities, MeetingAudioSource, Settings } from "../types";

interface Props {
  caps: Capabilities | null;
  settings: Settings | null;
  recording: boolean;
  notice?: string | null;
  speechModel?: string;
  onRecord: (sources: MeetingAudioSource[]) => void;
  onUploaded: () => void;
  onOpenSettings: () => void;
  onSettingsChange?: (settings: Settings) => void;
}

const SOURCE_OPTIONS: Record<string, MeetingAudioSource[]> = {
  microphone: ["microphone"],
  system: ["system"],
  both: ["microphone", "system"],
};

export function MeetingActions({
  caps, settings, recording, notice, onRecord, onUploaded, onOpenSettings,
  onSettingsChange, speechModel,
}: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState("microphone");
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<{ message: string; error: boolean } | null>(null);
  const [languageNotice, setLanguageNotice] = useState("");
  const [savingLanguage, setSavingLanguage] = useState(false);

  const blocked = blockedReason(caps, settings);
  const liveAvailable = !!caps?.live.available;
  const liveNeedsPreparation = liveAvailable && caps?.live.cached === false;
  const finalNeedsPreparation = settings?.mode !== "diarize"
    && !!caps?.asr_backend && caps.asr_cached === false;
  const liveBlocked = !!blocked || liveNeedsPreparation;
  const uploadBlocked = !!blocked || recording || uploading || savingLanguage || finalNeedsPreparation;
  const captureSources = SOURCE_OPTIONS[source];

  const recent = settings?.recent_languages ?? [];
  const languages = (caps?.languages ?? []).filter((language) => language.code !== "auto");

  async function saveLanguage(patch: Partial<Settings>) {
    if (!settings || savingLanguage) return;
    setLanguageNotice("");
    setSavingLanguage(true);
    try {
      const saved = await api.updateSettings(patch);
      onSettingsChange?.(saved);
    } catch (reason) {
      setLanguageNotice(reason instanceof Error ? reason.message : "The language could not be saved.");
    } finally {
      setSavingLanguage(false);
    }
  }


  async function submitFiles(list: FileList | null) {
    if (!list || uploadBlocked) return;
    setUploadNotice(null);
    const extensions = caps?.audio_extensions ?? [];
    const accepted: File[] = [];
    const errors: string[] = [];
    for (const file of Array.from(list)) {
      const extension = "." + file.name.split(".").pop()?.toLowerCase();
      if (extensions.length && !extensions.includes(extension)) {
        errors.push(`${file.name} is not a supported audio file.`);
      } else {
        accepted.push(file);
      }
    }
    if (!accepted.length) {
      if (errors.length) setUploadNotice({ message: errors.join(" "), error: true });
      return;
    }

    const transcriptionOnly = settings?.mode !== "transcribe" && caps?.diarization_available === false;
    let uploaded = 0;
    setUploading(true);
    for (const file of accepted) {
      try {
        await api.upload(file);
        uploaded++;
      } catch (reason) {
        errors.push(`Could not start ${file.name}: ${(reason as Error).message}`);
      }
    }
    setUploading(false);

    if (uploaded > 0) onUploaded();
    if (errors.length) {
      setUploadNotice({ message: errors.join(" "), error: true });
    } else if (transcriptionOnly) {
      const label = uploaded === 1 ? "file is" : "files are";
      setUploadNotice({
        message: `${uploaded} ${label} queued for transcription without speaker labels because speaker identification is not set up.`,
        error: false,
      });
    } else if (uploaded) {
      setUploadNotice({ message: `${uploaded === 1 ? "File" : "Files"} added to Transcribe.`, error: false });
    }
  }

  const dropHandlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => { event.preventDefault(); if (!uploadBlocked) setDragging(true); },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      setDragging(false);
      void submitFiles(event.dataTransfer.files);
    },
  };
  return (
    <section className="meeting-actions meeting-actions--meetings">
        <div className="tnew__cards">
          <section className="tnew__card" aria-labelledby="tnew-record">
            <div>
              <h3 id="tnew-record">Live Recording</h3>
              <p>Live text, then a final transcript.</p>
            </div>
            <div className="tnew__action">
            <button
              type="button"
              className="tnew__record"
              disabled={!liveAvailable || liveBlocked || recording || uploading || savingLanguage || !captureSources.length}
              onClick={() => onRecord(captureSources)}
            >
              <span aria-hidden="true" />{recording ? "Recording…" : "Start recording"}
            </button>
            </div>
            <div className="tnew__fields">
              <div className="tfield"><span>Speech model</span><strong>{speechModel || shortModel(caps?.live.model) || "—"}</strong></div>
              <LanguageSelect label="Recording language" value={settings?.live_language ?? settings?.language ?? "auto"}
                               options={languages} recent={recent} disabled={!settings || savingLanguage}
                               onChange={(code) => void saveLanguage({ live_language: code })} />
              <label className="tfield">
                <span>Audio source</span>
                <select aria-label="Audio source" value={source} onChange={(event) => setSource(event.currentTarget.value)}>
                  <option value="microphone">Microphone</option>
                  <option value="system">System audio</option>
                  <option value="both">Microphone + system</option>
                </select>
              </label>
            </div>
          </section>

          <section className="tnew__card" aria-labelledby="tnew-file">
            <div>
              <h3 id="tnew-file">Import audio</h3>
              <p>Transcribe an audio or video file.</p>
            </div>
            <div className={`tnew__drop${dragging ? " is-dragging" : ""}${uploadBlocked ? " is-disabled" : ""}`} {...dropHandlers}>
              <button type="button" className="btn tnew__choose" disabled={uploadBlocked}
                      onClick={() => picker.current?.click()}>
                <UploadIcon size={16} />Choose file…
              </button>
              <span>{dragging ? "Drop to transcribe" : "or drop a file here"}</span>
            </div>
            <div className="tnew__fields">
              <div className="tfield"><span>Speech model</span><strong>{speechModel || shortModel(caps?.asr_model) || "—"}</strong></div>
              <LanguageSelect label="Import language" value={settings?.language ?? "auto"}
                              options={languages} recent={recent} disabled={!settings || savingLanguage}
                              onChange={(code) => void saveLanguage({ language: code })} />
            </div>
          </section>
        </div>

      <input
        ref={picker}
        className="meeting-actions__picker"
        type="file"
        multiple
        accept="audio/*,video/*"
        disabled={uploadBlocked}
        onChange={(event) => {
          void submitFiles(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />

      {source !== "microphone" && (
        <p className="meeting-actions__source-note">System audio excludes Parello itself. macOS may ask for audio-capture permission.</p>
      )}
      {languageNotice && <p className="meeting-actions__status is-error" role="alert">{languageNotice}</p>}
      {blocked && <div className="note err" role="alert">{blocked} <button type="button" onClick={onOpenSettings}>Open Settings</button></div>}
      {!blocked && liveNeedsPreparation && (
        <div className="note err" role="alert">
          The live transcript model is not ready on this Mac. Prepare it in Settings before recording. {" "}
          <button type="button" onClick={onOpenSettings}>Open Settings</button>
        </div>
      )}
      {!blocked && finalNeedsPreparation && (
        <div className="note err" role="alert">
          The final transcript model is not ready on this Mac. Prepare it in Settings before importing audio. {" "}
          <button type="button" onClick={onOpenSettings}>Open Settings</button>
        </div>
      )}
      {!recording && notice && <div className="note err" role="alert">{notice}</div>}
      {uploading && <p className="meeting-actions__status" role="status">Adding audio to Transcribe…</p>}
      {uploadNotice && <p className={`meeting-actions__status${uploadNotice.error ? " is-error" : ""}`}
        role={uploadNotice.error ? "alert" : "status"}>{uploadNotice.message}</p>}
      {!caps && <p className="meeting-actions__status" role="status">Checking live recording availability…</p>}
      {!blocked && caps && !liveAvailable && (
        <div className={`note${caps.live.error ? " err" : ""}`} role={caps.live.error ? "alert" : "status"}>
          {caps.live.error || "Live recording is unavailable in this setup."}
        </div>
      )}
    </section>
  );
}
