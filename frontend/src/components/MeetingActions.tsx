import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";

import { api } from "../api";
import { hasNativeBridge, nativeBridge } from "../dictation/nativeBridge";
import { blockedReason, isActive, SPEECH_UNAVAILABLE } from "../format";
import { useRecheck } from "../hooks/useRecheck";
import { LanguageSelect } from "./LanguageSelect";
import { Alert } from "./ui/Alert";
import type { Capabilities, Job, MeetingAudioSource, Settings } from "../types";

interface Props {
  caps: Capabilities | null;
  settings: Settings | null;
  jobs?: Job[];
  recording: boolean;
  /** The running recording, in place of the two cards. */
  liveCard?: ReactNode;
  microphoneDenied?: boolean;
  notice?: string | null;
  onRecord: (sources: MeetingAudioSource[]) => void;
  onUploaded: () => void;
  /** Opens Settings where the models are. */
  onOpenSettings: () => void;
  /** Opens the page that downloads the speech model. */
  onFinishSetup: () => void;
  onOpenSystemSettings: () => void;
  onSettingsChange?: (settings: Settings) => void;
  /** Set while the speech model downloads: shown in place of the warning that it is missing. */
  speechProgress?: string;
}

const SOURCE_OPTIONS: Record<string, MeetingAudioSource[]> = {
  microphone: ["microphone"],
  system: ["system"],
  both: ["microphone", "system"],
};

/** The menu's value for a saved list of sources. */
const sourceKey = (sources?: MeetingAudioSource[]) =>
  sources?.includes("system") ? (sources.includes("microphone") ? "both" : "system") : "microphone";

export function MeetingActions({
  caps, settings, jobs, recording, liveCard, microphoneDenied = false, notice,
  onRecord, onUploaded, onOpenSettings, onFinishSetup, onOpenSystemSettings,
  onSettingsChange, speechProgress,
}: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const source = picked ?? sourceKey(settings?.meeting_sources);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<{ message: string; error: boolean; ids?: string[] } | null>(null);
  const [badFiles, setBadFiles] = useState<string[]>([]);
  const [micAlertClosed, setMicAlertClosed] = useState(false);
  const [languageNotice, setLanguageNotice] = useState("");
  const [savingLanguage, setSavingLanguage] = useState(false);

  // "Added" and "queued" are old news once every added file is finished.
  const settled = uploadNotice?.ids?.every((id) => jobs?.some((job) => job.id === id && !isActive(job)));
  useEffect(() => { if (settled) setUploadNotice(null); }, [settled]);

  const blocked = blockedReason(caps, settings);
  const liveAvailable = !!caps?.live.available;
  const liveNeedsPreparation = liveAvailable && caps?.live.cached === false;
  const finalNeedsPreparation = settings?.mode !== "diarize"
    && !!caps?.asr_backend && caps.asr_cached === false;
  const liveBlocked = !!blocked || liveNeedsPreparation;
  const uploadBlocked = !!blocked || recording || uploading || savingLanguage || finalNeedsPreparation;
  const captureSources = SOURCE_OPTIONS[source];
  const rejected = badFiles;
  const micBlocked = microphoneDenied && captureSources.includes("microphone");
  const [onCall, setOnCall] = useState(false);
  // Only ask the Mac app while the offer to record both sides could be shown.
  const mayOfferBoth = !recording && !!settings && settings.meeting_suggestion !== false && source !== "both"
    && !microphoneDenied && liveAvailable && !liveBlocked;
  const askForCalls = mayOfferBoth && hasNativeBridge();
  const checkForCall = async () => setOnCall((await nativeBridge.callIsRunning()).active === true);
  useEffect(() => { if (askForCalls) void checkForCall().catch(() => {}); }, [askForCalls]); // eslint-disable-line react-hooks/exhaustive-deps
  useRecheck(askForCalls, checkForCall);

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

  async function chooseSource(value: string) {
    setPicked(value);
    setMicAlertClosed(false);
    try {
      onSettingsChange?.(await api.updateSettings({ meeting_sources: SOURCE_OPTIONS[value] }));
    } catch { /* still the choice for this visit; it is only not remembered */ }
  }

  function record() {
    if (micBlocked) setMicAlertClosed(false);
    else onRecord(captureSources);
  }

  async function submitFiles(list: FileList | null) {
    if (!list || uploadBlocked) return;
    setUploadNotice(null);
    const extensions = caps?.audio_extensions ?? [];
    const accepted: File[] = [];
    const unusable: string[] = [];
    const errors: string[] = [];
    for (const file of Array.from(list)) {
      const extension = "." + file.name.split(".").pop()?.toLowerCase();
      if (extensions.length && !extensions.includes(extension)) {
        unusable.push(file.name);
      } else {
        accepted.push(file);
      }
    }
    setBadFiles(unusable);
    if (!accepted.length) return;

    const transcriptionOnly = settings?.mode !== "transcribe" && caps?.diarization_available === false;
    const ids: string[] = [];
    setUploading(true);
    for (const file of accepted) {
      try {
        ids.push((await api.upload(file)).id);
      } catch (reason) {
        errors.push(`${file.name} could not be added: ${(reason as Error).message}`);
      }
    }
    setUploading(false);

    const uploaded = ids.length;
    if (uploaded > 0) onUploaded();
    if (errors.length) {
      setUploadNotice({ message: errors.join(" "), error: true });
    } else if (transcriptionOnly) {
      setUploadNotice({
        message: `${uploaded === 1 ? "File" : "Files"} added to Transcribe, without speaker labels. You can download them in Settings › Models.`,
        error: false, ids,
      });
    } else if (uploaded) {
      setUploadNotice({ message: `${uploaded === 1 ? "File" : "Files"} added to Transcribe.`, error: false, ids });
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
  const settingsButton = <button className="fb-btn is-primary" type="button" onClick={onOpenSettings}>Open Models</button>;

  return (
    <section aria-label="New transcript" className="meeting-actions">
      <div className="list-head">
        <div>
          <h1>Transcribe</h1>
          <p className="list-lede">Record a meeting or drop in a file. Everything stays on this Mac.</p>
        </div>
        <LanguageSelect value={settings?.live_language ?? settings?.language ?? "auto"} options={languages} recent={recent}
                        disabled={!settings || savingLanguage || recording}
                        onChange={(code) => void saveLanguage({ live_language: code, language: code })} />
      </div>
      {languageNotice && <p className="meeting-actions__status is-error" role="alert">{languageNotice}</p>}
      {recording ? liveCard : <div className="tnew__cards">
        <section className="tnew__card" aria-labelledby="tnew-record">
          <div>
            <h3 id="tnew-record">Live recording</h3>
            <p>Live text, then a final transcript.</p>
          </div>
          {micBlocked && !micAlertClosed ? (
            <Alert tone="error" title="Parello can’t hear you" actions={<>
              <button className="fb-btn" type="button" onClick={() => setMicAlertClosed(true)}>Not now</button>
              <button className="fb-btn is-primary" type="button" onClick={onOpenSystemSettings}>Open System Settings</button>
            </>}>Microphone access is turned off for Parello.</Alert>
          ) : (
            <div className="tnew__action">
              <button className="tnew__record" type="button"
                      disabled={!liveAvailable || liveBlocked || uploading || savingLanguage} onClick={record}>
                <span aria-hidden="true" />Start recording
              </button>
            </div>
          )}
          {/* One cell of the card's row grid, for the choice and the offer below it. */}
          <div className="tnew__source">
            <label className="tr-option">
              <span>Record from</span>
              <select aria-label="Audio source" value={source}
                      onChange={(event) => void chooseSource(event.currentTarget.value)}>
                <option value="microphone">Microphone</option>
                <option value="system">System audio</option>
                <option value="both">Microphone + system</option>
              </select>
            </label>
            {mayOfferBoth && onCall && (
              <div className="tnew__call">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.5 2.8.6a2 2 0 0 1 1.8 2.1z" /></svg>
                <span>Looks like you’re on a call. Record&nbsp;both&nbsp;sides?</span>
                <button type="button" className="fb-btn" disabled={uploading || savingLanguage}
                        onClick={() => onRecord(SOURCE_OPTIONS.both)}>Record both</button>
              </div>
            )}
          </div>
        </section>

        <section className="tnew__card" aria-labelledby="tnew-file">
          <div>
            <h3 id="tnew-file">Import audio</h3>
            <p>Transcribe an audio or video file.</p>
          </div>
          {/* aria-disabled, not disabled: a disabled button gets no drag events, and the web view would open the dropped file. */}
          <button type="button" aria-disabled={uploadBlocked} {...dropHandlers}
                  className={`tnew__drop${rejected.length ? " is-invalid" : ""}${dragging ? " is-dragging" : ""}${uploadBlocked ? " is-disabled" : ""}`}
                  onClick={() => { if (!uploadBlocked) picker.current?.click(); }}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M5 20h14" /></svg>
            <span>
              {rejected.length ? `“${rejected[0]}”${rejected.length > 1 ? ` and ${rejected.length - 1} more` : ""} can’t be transcribed. Click to try another file`
                : "Choose a file or drop it here"}
            </span>
          </button>
          {rejected.length > 0 && (
            <div className="field-msg" role="alert" style={{ marginTop: -4 }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5" /><path d="M12 16.5v.01" /></svg>
              <span>Use an audio or video file, for example m4a, mp3, wav, mp4 or mov.</span>
            </div>
          )}
        </section>
      </div>}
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

      {!recording && source !== "microphone" && (
        <p className="meeting-actions__source-note">System audio is everything your Mac plays, such as the other side of a call. macOS may ask you to allow it.</p>
      )}
      {blocked && <Alert tone="error" title="Transcription isn’t available" actions={settingsButton}>{blocked}</Alert>}
      {!blocked && (liveNeedsPreparation || finalNeedsPreparation) && (speechProgress ? (
        <Alert tone="busy" title={speechProgress} actions={<button className="list-btn" type="button" onClick={onFinishSetup}>View download</button>}>
          You can record as soon as it is ready.
        </Alert>
      ) : (
        <Alert tone="warn" title="Parello needs its speech model first"
               actions={<button className="fb-btn is-primary" type="button" onClick={onFinishSetup}>Finish speech setup</button>}>
          Without it Parello can’t write down your meetings.
        </Alert>
      ))}
      {!recording && notice && <div className="note err" role="alert">{notice}</div>}
      {uploading && <p className="meeting-actions__status" role="status">Adding audio to Transcribe…</p>}
      {uploadNotice && <p className={`meeting-actions__status${uploadNotice.error ? " is-error" : ""}`}
        role={uploadNotice.error ? "alert" : "status"}>{uploadNotice.message}</p>}
      {!caps && <p className="meeting-actions__status" role="status">Getting ready…</p>}
      {!blocked && caps && !liveAvailable && (
        <div className={`note${caps.live.error ? " err" : ""}`} role={caps.live.error ? "alert" : "status"}>
          {caps.live.error || SPEECH_UNAVAILABLE}
        </div>
      )}
    </section>
  );
}
