import { useEffect, useState } from "react";

import { ModelPicker } from "./ModelPicker";
import { Modal } from "./ui/Modal";
import { Switch } from "./ui/Switch";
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
const QUIET_OPTIONS: [Settings["quiet_stop"], string][] = [
  ["stop", "Warn, then stop"], ["ask", "Warn only"], ["off", "Do nothing"],
];
const RETENTION_WARNING =
  "Parello will permanently delete recording audio once transcripts are final. Transcripts stay. Continue?";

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
  onAppearanceChange: (mode: AppearanceMode) => Promise<void>;
}

export function SettingsModal({
  open, initialSection, onClose, settings, preferences, preferencesError, onRetryPreferences,
  capabilitiesError, onRetryCapabilities, onSpeechPreparationChanged,
  nativeSnapshot, onSettingsSaved, onPreferencesChanged,
  onNativeSnapshotChanged, onSaveAudioDevice, onSaveFlowBarEdge,
  appearanceMode, appearanceError, appearanceSaving, onAppearanceChange,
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
      if (path !== null) onSettingsSaved(await api.updateSettings({ output_folder: path }));
    } catch (reason) {
      setOutputFolderError(reason instanceof Error ? reason.message : "The output folder could not be saved.");
    } finally {
      setSavingOutputFolder(false);
    }
  }

  async function saveRetention(next: Settings["audio_retention"]) {
    if (settings.audio_retention === "keep" && next !== "keep" && !window.confirm(RETENTION_WARNING)) return;
    setRetentionError("");
    try { onSettingsSaved(await api.saveSettings({ ...settings, audio_retention: next })); }
    catch (reason) { setRetentionError(reason instanceof Error ? reason.message : "Recording audio retention could not be saved."); }
  }

  async function saveQuietStop(next: Settings["quiet_stop"]) {
    setQuietError("");
    try { onSettingsSaved(await api.saveSettings({ ...settings, quiet_stop: next })); }
    catch (reason) { setQuietError(reason instanceof Error ? reason.message : "The setting could not be saved."); }
  }

  // The result appears in the app's own update window, not here.
  async function checkForUpdates() {
    try { setUpdateNote((await nativeBridge.checkForUpdates()).status === "unconfigured" ? UPDATES_UNAVAILABLE : ""); }
    catch (reason) { setUpdateNote(`Couldn't check for updates: ${reason instanceof Error ? reason.message : "Unknown error."}`); }
  }

  async function saveAutoUpdate(enabled: boolean) {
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
    try { onNativeSnapshotChanged(await nativeBridge.snapshot()); }
    catch (reason) { setNativeActionError(reason instanceof Error ? reason.message : "System status could not be refreshed."); }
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
    ? reloadError(preferencesError, onRetryPreferences, "Retry settings")
    : <p className="list-caption" role="status">Loading dictation settings…</p>;
  const sectionTitle = SECTIONS.find(([key]) => key === section)?.[1] ?? "";

  return (
    <Modal open={open} onClose={onClose} title="Settings" size="sheet">
      <div className="sheet">
        <nav className="sheet-nav" aria-label="Settings sections">
          <h2>Settings</h2>
          {SECTIONS.map(([key, label]) => (
            <button key={key} type="button" aria-current={section === key ? "page" : undefined} onClick={() => setSection(key)}>{label}</button>
          ))}
        </nav>
        <div className="sheet-body">
          <div className="sheet-head">
            <h3>{sectionTitle}</h3>
            <button type="button" className="list-btn is-primary" onClick={onClose}>Done</button>
          </div>
          <div className="sheet-main">
          {section === "general" && (
            <>
              {capabilitiesError && reloadError(capabilitiesError, onRetryCapabilities, "Retry model status")}
              <div className="list-group">
                <div className="list-row">
                    <div className="list-grow">
                      <div className="list-title">Output folder</div>
                      <div className="list-sub">{settings.output_folder || "~/Documents/Parello"}</div>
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
                        onClick={() => void onAppearanceChange(mode)}>{label}</button>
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
                      {nativeSnapshot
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
                  <button type="button" className="list-btn is-plain" aria-label="Refresh microphones" onClick={() => void refreshNativeSnapshot()}>Refresh</button>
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
                    ? <button type="button" className="list-btn" onClick={() => void requestMicrophone()}>Request access</button>
                    : <button type="button" className="list-btn" onClick={() => void openSystemSettings("microphone")}>Open System Settings</button>}
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Accessibility</div><div className="list-sub">{permissionWord(permissions?.accessibility)} · used for guarded text insertion</div></div>
                  <button type="button" className="list-btn" onClick={() => void openSystemSettings("accessibility")}>Open System Settings</button>
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Input Monitoring</div><div className="list-sub">{permissionWord(permissions?.input_monitoring)} · needed to hear your dictation key; Accessibility may be needed too</div></div>
                  {permissions?.input_monitoring === "granted"
                    ? <button type="button" className="list-btn" onClick={() => void openSystemSettings("input_monitoring")}>Open System Settings</button>
                    : <button type="button" className="list-btn" onClick={() => void requestInputMonitoring()}>Request access</button>}
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Dictation key</div><div className="list-sub">{nativeSnapshot ? (nativeSnapshot.shortcuts.running ? "Active" : "Not active") : "Unavailable"}{nativeSnapshot?.shortcuts.error ? ` · ${nativeSnapshot.shortcuts.error}` : ""}</div></div>
                  {nativeSnapshot && !nativeSnapshot.shortcuts.running && <button type="button" className="list-btn" onClick={() => void retryShortcuts()}>Retry</button>}
                  <button type="button" className="list-btn is-plain" onClick={() => void refreshNativeSnapshot()}>Refresh status</button>
                </div>
              </div>
              <p className="list-caption">Status comes directly from macOS.</p>
              {nativeActionError && <p className="list-caption is-error" role="alert">{nativeActionError}</p>}
            </>
          )}

          {section === "models" && (
            <>
              <p className="list-caption sheet-intro">Speech stays on this Mac. Parello downloads the model only when you ask.</p>
               <ModelPicker onRetryCapabilities={onRetryCapabilities} onPreferencesChanged={onPreferencesChanged} onSpeechPreparationChanged={onSpeechPreparationChanged} />
            </>
          )}

          {section === "privacy" && (
            <>
              <div className="list-group">
                {preferences && (
                  <div className="list-row">
                    <div className="list-grow"><div className="list-title">Save dictation history</div><div className="list-sub">Keep transcripts available in the Dictation view.</div></div>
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
                  <select id="audio-retention" value={settings.audio_retention} onChange={(e) => void saveRetention(e.target.value as Settings["audio_retention"])}>
                    {RETENTION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
                <div className="list-row">
                  <div className="list-grow"><div className="list-title">Speech processing</div><div className="list-sub">Speech and cleanup inference run locally. Model downloads happen only when you request them.</div></div>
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
    </Modal>
  );
}
