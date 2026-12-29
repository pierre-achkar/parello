import { useEffect, useRef, useState } from "react";

import { ModelPicker, type ModelPickerProps } from "./ModelPicker";
import { Alert } from "./ui/Alert";
import { ConfirmModal } from "./ui/ConfirmModal";
import { Modal } from "./ui/Modal";
import { Switch } from "./ui/Switch";
import { toast } from "./ui/Toast";
import { api } from "../api";
import { nativeBridge } from "../dictation/nativeBridge";
import type { AppearanceMode, DictationPreferences, FlowBarEdge, NativePermissionStatus, NativeWorkspaceSnapshot, AutoUpdateState } from "../dictation/types";
import type { DictationCapabilities, Settings } from "../types";

export type SectionKey = "general" | "permissions" | "models" | "privacy" | "version";
const SECTIONS: [SectionKey, string][] = [
  ["general", "General"],
  ["permissions", "Permissions"],
  ["models", "Models"],
  ["privacy", "Privacy"],
  ["version", "Version"],
];
const FLOW_BAR_EDGES: [FlowBarEdge, string][] = [["bottom", "Bottom"], ["top", "Top"], ["left", "Left"], ["right", "Right"]];
const APPEARANCES: [AppearanceMode, string][] = [["system", "Auto"], ["light", "Light"], ["dark", "Dark"]];
/** Wording for the status macOS reports; anything else is never guessed. */
const PERMISSION_WORDS: Record<NativePermissionStatus, string> = {
  granted: "Allowed",
  denied: "Not allowed",
  not_determined: "Not requested yet",
  restricted: "Restricted by macOS",
  not_required: "Not needed",
  unavailable: "Unavailable",
};

const RETENTION_OPTIONS: [Settings["audio_retention"], string][] = [
  ["keep", "Keep"], ["30d", "Delete after 30 days"], ["after_final", "Delete when the final transcript is ready"],
];
/** The options run from never to at once. */
const deletesSooner = (next: Settings["audio_retention"], now: Settings["audio_retention"]) => {
  const order = RETENTION_OPTIONS.map(([value]) => value);
  return order.indexOf(next) > order.indexOf(now);
};
const QUIET_OPTIONS: [Settings["quiet_stop"], string][] = [
  ["stop", "Warn, then stop"], ["ask", "Warn only"], ["off", "Do nothing"],
];
const DEFAULT_FOLDER = "~/Documents/Parello";
const MAX_NAME = 30;

const UPDATES_UNAVAILABLE = "Update checks aren't set up for this build.";

interface Props {
  open: boolean;
  /** Section to show each time the sheet opens; defaults to General. */
  initialSection?: SectionKey;
  onClose: () => void;
  settings: Settings;
  preferences: DictationPreferences | null;
  preferencesError: string;
  onRetryPreferences: () => Promise<void>;
  dictationCapabilities: DictationCapabilities | null;
  capabilitiesError: string;
  onRetryCapabilities: () => Promise<void>;
  onSpeechPreparationChanged?: () => void;
  speakers?: ModelPickerProps["speakers"];
  nativeSnapshot: NativeWorkspaceSnapshot | null;
  onSettingsSaved: (settings: Settings) => void;
  onPreferencesChanged: (preferences: DictationPreferences) => void;
  onCapabilitiesChanged: (capabilities: DictationCapabilities | null) => void;
  onNativeSnapshotChanged: (snapshot: NativeWorkspaceSnapshot | null) => void;
  onSaveAudioDevice: (deviceID: string | null) => Promise<NativeWorkspaceSnapshot>;
  /** Desktop only: moves the Flow Bar to a screen edge. */
  onSaveFlowBarEdge?: (edge: FlowBarEdge) => Promise<NativeWorkspaceSnapshot>;
  appearanceMode: AppearanceMode;
  appearanceError: string;
  appearanceSaving: boolean;
  /** Resolves to whether the choice was saved. */
  onAppearanceChange: (mode: AppearanceMode) => Promise<boolean | void>;
  /** Missing while a recording runs. */
  onStartTour?: () => void;
}

export function SettingsModal({
  open, initialSection, onClose, settings, preferences, preferencesError, onRetryPreferences,
  dictationCapabilities, capabilitiesError, onRetryCapabilities, onSpeechPreparationChanged,
  speakers, nativeSnapshot, onSettingsSaved, onPreferencesChanged,
  onNativeSnapshotChanged, onSaveAudioDevice, onSaveFlowBarEdge,
  appearanceMode, appearanceError, appearanceSaving, onAppearanceChange, onStartTour,
}: Props) {
  const [section, setSection] = useState<SectionKey>("general");
  const [savingAudioDevice, setSavingAudioDevice] = useState(false);
  const [audioDeviceError, setAudioDeviceError] = useState("");
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [preferenceActionError, setPreferenceActionError] = useState("");
  const [nativeActionError, setNativeActionError] = useState("");
  const [savingFlowBarEdge, setSavingFlowBarEdge] = useState(false);
  const [flowBarEdgeError, setFlowBarEdgeError] = useState("");
  const [savingOutputFolder, setSavingOutputFolder] = useState(false);
  const [outputFolderError, setOutputFolderError] = useState("");
  const [retentionError, setRetentionError] = useState("");
  const [quietError, setQuietError] = useState("");
  /** A choice that deletes audio, waiting for a yes. */
  const [askRetention, setAskRetention] = useState<Settings["audio_retention"] | null>(null);
  /** What is typed in "Your name"; null shows the stored name. */
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [nameError, setNameError] = useState("");
  const sendingName = useRef<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [keyChecked, setKeyChecked] = useState(false);
  // null until the app answers; the answer says whether this build can update at all.
  const [autoUpdate, setAutoUpdate] = useState<AutoUpdateState | null>(null);
  const [updateNote, setUpdateNote] = useState("");
  useEffect(() => {
    if (open) nativeBridge.autoUpdate().then(setAutoUpdate).catch(() => setAutoUpdate(null));
  }, [open]);
  const permissions = nativeSnapshot?.permissions;
  const permissionWord = (status: NativePermissionStatus | undefined) => (status ? PERMISSION_WORDS[status] : "Unavailable");

  useEffect(() => {
    if (open) setSection(initialSection ?? "general");
  }, [open, initialSection]);

  useEffect(() => setKeyChecked(false), [open, section]);
  useEffect(() => { if (!open) setAskRetention(null); }, [open]);

  useEffect(() => {
    if (open && section === "models") onRetryCapabilities();
  }, [open, section, onRetryCapabilities]);

  async function savePreferences(patch: Partial<DictationPreferences>) {
    setSavingPreferences(true);
    setPreferenceActionError("");
    try {
      const next = await api.updateDictationPreferences(patch);
      onPreferencesChanged(next);
      await onRetryCapabilities();
    } catch (reason) {
      setPreferenceActionError(reason instanceof Error ? reason.message : "Dictation settings could not be saved.");
    } finally {
      setSavingPreferences(false);
    }
  }

  async function saveOutputFolder(reset = false) {
    setSavingOutputFolder(true);
    setOutputFolderError("");
    try {
      const path = reset ? "" : (await nativeBridge.chooseOutputFolder()).path;
      if (path !== null) {
        const saved = await api.updateSettings({ output_folder: path });
        onSettingsSaved(saved);
        toast(`New transcripts go to ${saved.output_folder || DEFAULT_FOLDER}`);
      }
    } catch (reason) {
      setOutputFolderError(reason instanceof Error ? reason.message : "The output folder could not be saved.");
    } finally {
      setSavingOutputFolder(false);
    }
  }

  async function saveRetention(next: Settings["audio_retention"]) {
    setAskRetention(null);
    setRetentionError("");
    try { onSettingsSaved(await api.updateSettings({ audio_retention: next })); }
    catch (reason) { setRetentionError(reason instanceof Error ? reason.message : "Recording audio retention could not be saved."); }
  }

  async function saveQuietStop(next: Settings["quiet_stop"]) {
    setQuietError("");
    try { onSettingsSaved(await api.updateSettings({ quiet_stop: next })); }
    catch (reason) { setQuietError(reason instanceof Error ? reason.message : "The setting could not be saved."); }
  }

  /** On Enter, on leaving the field and on closing the sheet; the same name is sent only once. */
  async function saveName() {
    if (nameDraft === null) return;
    const name = nameDraft.trim();
    if (name === (sendingName.current ?? settings.display_name ?? "")) {
      if (sendingName.current === null) setNameDraft(null);
      return;
    }
    const settle = () => setNameDraft((draft) => draft?.trim() === name ? null : draft);
    sendingName.current = name;
    setNameError("");
    try {
      onSettingsSaved(await api.updateSettings({ display_name: name }));
      settle();
    } catch (reason) {
      const why = reason instanceof Error ? reason.message : "Your name could not be saved.";
      settle();
      setNameError(why);
      // The row may be gone by now: another section, or the sheet was closed.
      if (!document.getElementById("settings-name")) toast(why, true);
    } finally {
      if (sendingName.current === name) sendingName.current = null;
    }
  }

  function close() {
    void saveName();
    onClose();
  }

  async function changeAppearance(mode: AppearanceMode) {
    if (await onAppearanceChange(mode) && mode === "system") toast("Parello now follows your macOS appearance");
  }

  // The result appears in the app's own update window, not here.
  async function checkForUpdates() {
    try { setUpdateNote((await nativeBridge.checkForUpdates()).status === "unconfigured" ? UPDATES_UNAVAILABLE : ""); }
    catch (reason) { setUpdateNote(`Couldn't check for updates: ${reason instanceof Error ? reason.message : "Unknown error."}`); }
  }

  async function saveAutoUpdate(enabled: boolean) {
    setUpdateNote("");
    try { setAutoUpdate(await nativeBridge.autoUpdate(enabled)); }
    catch (reason) { setUpdateNote(`The setting could not be saved: ${reason instanceof Error ? reason.message : "Unknown error."}`); }
  }

  async function saveAudioDevice(deviceID: string | null) {
    setSavingAudioDevice(true);
    setAudioDeviceError("");
    try {
      onNativeSnapshotChanged(await onSaveAudioDevice(deviceID));
    } catch (reason) {
      setAudioDeviceError(reason instanceof Error ? reason.message : "The microphone selection could not be saved.");
    } finally {
      setSavingAudioDevice(false);
    }
  }

  async function saveFlowBarEdge(edge: FlowBarEdge) {
    if (!onSaveFlowBarEdge) return;
    setSavingFlowBarEdge(true);
    setFlowBarEdgeError("");
    try {
      onNativeSnapshotChanged(await onSaveFlowBarEdge(edge));
    } catch (reason) {
      setFlowBarEdgeError(reason instanceof Error ? reason.message : "The Flow Bar position could not be saved.");
    } finally {
      setSavingFlowBarEdge(false);
    }
  }

  async function openSystemSettings(which: "microphone" | "accessibility" | "input_monitoring") {
    setNativeActionError("");
    try { await nativeBridge.openSettings(which); }
    catch (reason) { setNativeActionError(reason instanceof Error ? reason.message : "System Settings could not be opened."); }
  }

  async function refreshNativeSnapshot() {
    setNativeActionError("");
    setRefreshing(true);
    try {
      const next = await nativeBridge.snapshot();
      onNativeSnapshotChanged(next);
      return next;
    } catch (reason) {
      setNativeActionError(reason instanceof Error ? reason.message : "System status could not be refreshed.");
    } finally {
      setRefreshing(false);
    }
  }

  async function refreshMicrophones() {
    const found = (await refreshNativeSnapshot())?.audio_devices.length;
    if (found !== undefined) toast(`Found ${found} microphone${found === 1 ? "" : "s"}`);
  }

  async function refreshKey() {
    setKeyChecked(false);
    if (await refreshNativeSnapshot()) setKeyChecked(true);
  }

  async function requestMicrophone() {
    setNativeActionError("");
    try { onNativeSnapshotChanged(await nativeBridge.requestMicrophone()); }
    catch (reason) { setNativeActionError(reason instanceof Error ? reason.message : "Microphone access could not be requested."); }
  }

  async function requestInputMonitoring() {
    setNativeActionError("");
    try { onNativeSnapshotChanged(await nativeBridge.requestInputMonitoring()); }
    catch (reason) { setNativeActionError(reason instanceof Error ? reason.message : "Input Monitoring could not be requested."); }
  }

  async function retryShortcuts() {
    setNativeActionError("");
    try { onNativeSnapshotChanged(await nativeBridge.retryShortcuts()); }
    catch (reason) { setNativeActionError(reason instanceof Error ? reason.message : "The dictation key could not be restarted."); }
  }

  const reloadError = (message: string, retry: () => unknown, retryLabel: string) => (
    <p className="list-caption is-error" role="alert">{message} <button type="button" className="list-btn is-plain" onClick={() => void retry()}>{retryLabel}</button></p>
  );
  const prefsPlaceholder = preferencesError
    ? reloadError(preferencesError, onRetryPreferences, "Try again")
    : <p className="list-caption" role="status">Loading dictation settings…</p>;
  const accessibilityOff = permissions?.accessibility === "denied";
  const sectionTitle = SECTIONS.find(([key]) => key === section)?.[1] ?? "";

  return (
    <Modal open={open} onClose={close} title="Settings" size="sheet">
      <div className="sheet">
        <nav className="sheet-nav" aria-label="Settings sections">
          <h2>Settings</h2>
          {SECTIONS.map(([key, label]) => (
            <button key={key} type="button" data-autofocus={key === (initialSection ?? "general") || undefined} aria-current={section === key ? "page" : undefined} onClick={() => setSection(key)}>{label}</button>
          ))}
        </nav>
        <div className="sheet-body">
          <div className="sheet-head">
            <h3>{sectionTitle}</h3>
            <button type="button" className="list-btn is-primary" onClick={close}>Done</button>
          </div>
          <div className="sheet-main">
          {section === "general" && (
            <>
              {capabilitiesError && reloadError(capabilitiesError, onRetryCapabilities, "Try again")}
              {settings.output_folder_missing && (
                <Alert tone="error" title="Output folder not found" actions={
                  <button className="fb-btn is-primary" type="button" disabled={savingOutputFolder} onClick={() => void saveOutputFolder()}>Choose folder…</button>
                }>{settings.output_folder} {settings.output_folder?.startsWith("/Volumes/")
                  ? "can’t be found. Its drive may not be connected." : "was moved or deleted."}</Alert>
              )}
              <div className="list-group">
                <div className="list-row">
                    <div className="list-grow">
                      <div className="list-title">Output folder</div>
                      <div className="list-sub">{settings.output_folder || DEFAULT_FOLDER}</div>
                      <div className="list-sub">Applies to new transcriptions.</div>
                      {outputFolderError && <p className="list-caption is-error" role="alert">{outputFolderError}</p>}
                    </div>
                    {settings.output_folder && (
                      <button type="button" className="list-btn" disabled={savingOutputFolder} onClick={() => void saveOutputFolder(true)}>Use default</button>
                    )}
                    <button type="button" className="list-btn" disabled={savingOutputFolder} onClick={() => void saveOutputFolder()}>Choose folder…</button>
                  </div>
                <div className="list-row">
                  <div className="list-grow">
                    <div className="list-title" id="settings-appearance-label">Appearance</div>
                    <div className="list-sub">Auto follows your macOS appearance.</div>
                  </div>
                  <div className="sheet-seg" role="group" aria-labelledby="settings-appearance-label">
                    {APPEARANCES.map(([mode, label]) => (
                      <button key={mode} type="button" aria-pressed={appearanceMode === mode} disabled={appearanceSaving}
                        onClick={() => void changeAppearance(mode)}>{label}</button>
                    ))}
                  </div>
                </div>
                <div className="list-row">
                  <div className="list-grow">
                    <label className="list-title" htmlFor="quiet-stop">When a recording goes quiet</label>
                    <div className="list-sub">After 2 minutes without speech on any audio source.</div>
                    {quietError && <p className="list-caption is-error" role="alert">{quietError}</p>}
                  </div>
                  <select id="quiet-stop" value={settings.quiet_stop ?? "stop"} onChange={(e) => void saveQuietStop(e.target.value as Settings["quiet_stop"])}>
                    {QUIET_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                {onSaveFlowBarEdge && (
                  <div className="list-row">
                    <div className="list-grow">
                      <div className="list-title" id="settings-flow-bar-label">Flow Bar position</div>
                      <div className="list-sub">Where the Flow Bar rests on this screen. You can also drag it.</div>
                    </div>
                    <div className="sheet-seg" role="group" aria-labelledby="settings-flow-bar-label">
                      {FLOW_BAR_EDGES.map(([edge, label]) => (
                        <button key={edge} type="button" aria-pressed={(nativeSnapshot?.flow_bar_edge ?? "bottom") === edge}
                          disabled={savingFlowBarEdge} onClick={() => void saveFlowBarEdge(edge)}>{label}</button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="list-row">
                  <div className="list-grow">
                    <label className="list-title" htmlFor="settings-audio-device">Microphone</label>
                    <div className="list-sub">
                      {refreshing ? "Looking for microphones…" : nativeSnapshot
                        ? `${nativeSnapshot.audio_devices.length} input${nativeSnapshot.audio_devices.length === 1 ? "" : "s"} available.`
                        : "Microphone choices are not available right now."}
                    </div>
                  </div>
                  {nativeSnapshot && <>
                    <select id="settings-audio-device" value={nativeSnapshot.selected_audio_device_id ?? ""} disabled={savingAudioDevice}
                      onChange={(event) => void saveAudioDevice(event.currentTarget.value || null)}>
                      <option value="">System default</option>
                      {nativeSnapshot.audio_devices.map((device) => <option key={device.id} value={device.id}>{device.name}</option>)}
                    </select>
                  </>}
                  <button type="button" className="list-btn is-plain" aria-label="Refresh microphones" disabled={refreshing} onClick={() => void refreshMicrophones()}>{refreshing ? "Checking…" : "Refresh"}</button>
                </div>
                <div className="list-row">
                  <div className="list-grow">
                    <label className="list-title" htmlFor="settings-name">Your name</label>
                    <div className="list-sub">Used in the greeting on Home. Leave it empty for no name.</div>
                    {nameError && <p className="list-caption is-error" role="alert">{nameError}</p>}
                  </div>
                  <input id="settings-name" type="text" maxLength={MAX_NAME} autoComplete="off"
                    value={nameDraft ?? settings.display_name ?? ""}
                    onChange={(event) => setNameDraft(event.currentTarget.value)}
                    onBlur={() => void saveName()}
                    onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) void saveName(); }} />
                </div>
                <div className="list-row">
                  <div className="list-grow">
                    <div className="list-title">Tour</div>
                    <div className="list-sub">Shows you where everything is, in less than a minute.</div>
                  </div>
                  <button type="button" className="list-btn" disabled={!onStartTour} onClick={onStartTour}
                    title={onStartTour ? undefined : "Available when no recording is running."}>Start the tour</button>
                </div>
              </div>
              {flowBarEdgeError && <p className="list-caption is-error" role="alert">{flowBarEdgeError}</p>}
              {appearanceError && <p className="list-caption is-error" role="alert">{appearanceError}</p>}
              {audioDeviceError && <p className="list-caption is-error" role="alert">{audioDeviceError}</p>}
              {nativeActionError && <p className="list-caption is-error" role="alert">{nativeActionError}</p>}
            </>
          )}

          {section === "permissions" && (
            <>
              <div className="list-group">
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Microphone</div><div className="list-sub">{permissionWord(permissions?.microphone)}</div></div>
                  {permissions?.microphone === "not_determined"
                    ? <button type="button" className="list-btn" aria-label="Allow Microphone" onClick={() => void requestMicrophone()}>Allow</button>
                    : <button type="button" className="list-btn" onClick={() => void openSystemSettings("microphone")}>Open System Settings</button>}
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Accessibility</div><div className="list-sub">{accessibilityOff
                    ? "Needed to type dictated text into other apps."
                    : `${permissionWord(permissions?.accessibility)}${permissions ? " · Parello can type into other apps" : ""}`}</div></div>
                  {accessibilityOff && <span className="pill pill--error">{permissionWord("denied")}</span>}
                  <button type="button" className={accessibilityOff ? "fb-btn" : "list-btn"} style={accessibilityOff ? { color: "var(--flow-accent-text)" } : undefined}
                    onClick={() => void openSystemSettings("accessibility")}>Open System Settings</button>
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Input Monitoring</div><div className="list-sub">{permissions?.input_monitoring === "granted"
                    ? "Allowed · Parello can hear your dictation key"
                    : `${permissionWord(permissions?.input_monitoring)} · needed to hear your dictation key; Accessibility may be needed too`}</div></div>
                  {permissions?.input_monitoring === "granted" && <span className="pill pill--ok">Allowed</span>}
                  {permissions?.input_monitoring === "granted"
                    ? <button type="button" className="list-btn" onClick={() => void openSystemSettings("input_monitoring")}>Open System Settings</button>
                    : <button type="button" className="list-btn" aria-label="Allow Input Monitoring" onClick={() => void requestInputMonitoring()}>Allow</button>}
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Dictation key</div><div className="list-sub">{nativeSnapshot ? (nativeSnapshot.shortcuts.running ? "Active" : "Not active") : "Unavailable"}{keyChecked ? " · checked just now" : ""}{nativeSnapshot?.shortcuts.error ? ` · ${nativeSnapshot.shortcuts.error}` : ""}</div></div>
                  {nativeSnapshot && !nativeSnapshot.shortcuts.running && <button type="button" className="list-btn" onClick={() => void retryShortcuts()}>Retry</button>}
                  <button type="button" className="list-btn is-plain" disabled={refreshing} onClick={() => void refreshKey()}>{refreshing ? "Checking…" : "Refresh status"}</button>
                </div>
              </div>
              <p className="list-caption">Status comes directly from macOS.</p>
              {nativeActionError && <p className="list-caption is-error" role="alert">{nativeActionError}</p>}
            </>
          )}

          {section === "models" && (
            <>
              <p className="list-caption sheet-intro">Speech stays on this Mac. Parello downloads the model only when you ask.</p>
              <ModelPicker onRetryCapabilities={onRetryCapabilities} onPreferencesChanged={onPreferencesChanged} onSpeechPreparationChanged={onSpeechPreparationChanged} speakers={speakers}
                languageUnsupported={dictationCapabilities?.stt.status === "ready" && !dictationCapabilities.stt.language_compatible} />
            </>
          )}

          {section === "privacy" && (
            <>
              <div className="list-group">
                {preferences && (
                  <div className="list-row">
                    <div className="list-grow"><div className="list-title">Save dictation history</div><div className="list-sub">Keep your dictations in the list on the Dictation page.</div></div>
                    <Switch label="Save dictation history" checked={preferences.history_enabled} disabled={savingPreferences}
                      onChange={(history_enabled) => void savePreferences({ history_enabled })} />
                  </div>
                )}
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Dictation audio</div><div className="list-sub">Audio is discarded when each dictation finishes.</div></div>
                  <span className="list-sub">Never kept</span>
                </div>
                <div className="list-row">
                  <div className="list-grow">
                    <label className="list-title" htmlFor="audio-retention">Recording audio</label>
                    <div className="list-sub">This affects audio only. Parello keeps the transcript.</div>
                  </div>
                  <select id="audio-retention" value={settings.audio_retention} onChange={(e) => {
                    const next = e.target.value as Settings["audio_retention"];
                    if (deletesSooner(next, settings.audio_retention)) setAskRetention(next);
                    else void saveRetention(next);
                  }}>
                    {RETENTION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Speech processing</div><div className="list-sub">Speech recognition and cleanup run on this Mac. Models download only when you ask.</div></div>
                  <span className="list-sub">On this Mac</span>
                </div>
              </div>
              {!preferences && prefsPlaceholder}
              {preferenceActionError && <p className="list-caption is-error" role="alert">{preferenceActionError}</p>}
              {retentionError && <p className="list-caption is-error" role="alert">{retentionError}</p>}
            </>
          )}

          {section === "version" && (
            <div className="list-group">
              <div className="list-row">
                <div className="list-grow">
                  <div className="list-title">Parello</div>
                  <div className="list-sub">{nativeSnapshot?.app_version
                    ? `Version ${nativeSnapshot.app_version}${nativeSnapshot.app_build && nativeSnapshot.app_build !== nativeSnapshot.app_version ? ` · Build ${nativeSnapshot.app_build}` : ""}`
                    : "Version unavailable."}</div>
                </div>
              </div>
              <div className="list-row">
                  <div className="list-grow">
                    <div className="list-title">Updates</div>
                    <div className="list-sub" role="status">
                      {updateNote || (autoUpdate && !autoUpdate.configured ? UPDATES_UNAVAILABLE
                        : autoUpdate?.enabled ? "Parello checks for updates once a day."
                        : "Parello contacts the update server only when you ask, unless you switch on the daily check.")}
                    </div>
                  </div>
                  <button type="button" className="list-btn" onClick={() => void checkForUpdates()}>Check for updates</button>
                </div>
              {autoUpdate?.configured && (
                <div className="list-row">
                  <div className="list-grow">
                    <div className="list-title">Check for updates once a day</div>
                  </div>
                  <Switch label="Check for updates once a day" checked={autoUpdate.enabled}
                          onChange={(enabled) => void saveAutoUpdate(enabled)} />
                </div>
              )}
            </div>
          )}
          </div>
        </div>
      </div>
      <ConfirmModal open={askRetention !== null}
                    title={settings.audio_retention === "keep" ? "Delete recording audio automatically?" : "Delete recording audio sooner?"}
                    confirmLabel={settings.audio_retention === "keep" ? "Delete automatically" : "Delete sooner"}
                    onCancel={() => setAskRetention(null)} onConfirm={() => { if (askRetention) void saveRetention(askRetention); }}>
        {askRetention === "30d"
          ? "Parello will permanently delete recording audio 30 days after its transcript is final."
          : `Parello will permanently delete recording audio as soon as its transcript is final${settings.audio_retention === "30d" ? ", instead of 30 days later" : ""}.`}
        <span className="sub">{askRetention === "30d"
          ? "This includes recordings you already have."
          : "Recordings that already have a final transcript lose their audio now, except where adding speaker labels failed or is still waiting. Speaker labels can't be added without the audio."} Transcripts stay.</span>
      </ConfirmModal>
    </Modal>
  );
}
