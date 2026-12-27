import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { DictationKeyRecorder } from "../components/DictationKeyRecorder";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import { CheckIcon, Logo } from "../icons";
import { useLocalAiSetup } from "../hooks/useLocalAiSetup";
import { usePractice } from "../hooks/usePractice";
import { KEEP_RUNNING } from "../models/preparationState";
import type { SpeechSetup } from "../hooks/useSpeechSetup";
import type { NativePermissionStatus, NativeWorkspaceSnapshot } from "../dictation/types";
import type { DictationCapabilities } from "../types";

export interface SpeechSetupScreenProps {
  speech: SpeechSetup;
  localAi: ReturnType<typeof useLocalAiSetup>;
  saving?: boolean;
  onSkip: () => void;
  onFinish: () => void;
}

export interface DictationSetupProps {
  capabilities: DictationCapabilities | null;
  snapshot: NativeWorkspaceSnapshot | null;
  mode: "permissions" | "shortcut";
  onRequestMicrophone: () => Promise<void>;
  onRequestInputMonitoring: () => Promise<void>;
  onOpenSystemSettings: (section: "microphone" | "accessibility" | "input_monitoring" | "keyboard") => Promise<void>;
  onRefreshSnapshot: () => Promise<void>;
  onSaveShortcuts: (key: string) => Promise<void>;
  onArmPractice: (armId: string) => Promise<unknown>;
  onDisarmPractice: (armId: string) => Promise<unknown>;
  onPracticeScope: (active: boolean) => Promise<unknown>;
  onFinish: () => void;
}

const message = (reason: unknown, fallback: string) => (reason instanceof Error ? reason.message : fallback);
const WORDS: Record<NativePermissionStatus, string> = {
  granted: "Allowed",
  denied: "Not allowed",
  not_determined: "Not requested",
  restricted: "Restricted by macOS on this Mac.",
  not_required: "Not needed on this Mac",
  unavailable: "Status unavailable",
};

/** macOS can authorize the shortcut through Accessibility alone. */
export function shortcutNeedsInputMonitoring(snapshot: NativeWorkspaceSnapshot | null) {
  return snapshot?.permissions.accessibility === "granted"
    && !snapshot.shortcuts.running && snapshot.permissions.input_monitoring !== "granted";
}

function StatusRow({ title, sub, help, children }: { title: string; sub: string; help?: string; children?: ReactNode }) {
  return (
    <div className="list-row">
      <div className="list-grow">
        <div className="list-title">{title}</div>
        {help && <div className="list-sub">{help}</div>}
        <div className="list-sub" role="status">{sub}</div>
      </div>
      {children}
    </div>
  );
}

const Allowed = ({ label }: { label: string }) => <span className="ob-ok" role="img" aria-label={label}><CheckIcon size={16} /></span>;

export function SpeechSetupScreen({ speech, localAi, saving, onSkip, onFinish }: SpeechSetupScreenProps) {
  const [includeSpeakers, setIncludeSpeakers] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  const speaker = speech.speakers?.status;
  const speakerBusy = speaker === "downloading" || speech.speakerRequest;
  const busy = speech.busy || speech.acting || speakerBusy;
  const canDownload = !speech.ready && !busy && !speech.statusError && speech.option?.runtime_available;
  const downloadSpeakers = includeSpeakers && (speaker === "missing" || speaker === "failed");
  const size = speech.option?.size_label;
  const downloadLocalAi = localAi.include && localAi.canPick;
  const label = speech.retry ? "Retry download" : downloadSpeakers || downloadLocalAi ? "Download models" : `Download Parakeet${size ? ` · ${size}` : ""}`;
  const speakerStatus = speakerBusy ? "Downloading speaker labels…"
    : speaker === "ready" ? "Installed"
      : speaker === "failed" ? "Download failed. You can still transcribe without speaker labels."
        : speaker === "missing" ? "Not downloaded"
          : speech.option || speech.statusError ? "Status unavailable" : "Checking…";

  return (
    <main className="ob ob-speech" onKeyDown={(event) => {
      if (event.key === "Enter" && event.target === heading.current && speech.ready && !busy && !saving) onFinish();
    }}>
      <div className="obbody">
        <section className="obin" aria-labelledby="ob-title">
          <div className="obmark"><Logo size={64} /></div>
          <h1 className="obh" id="ob-title" ref={heading} tabIndex={-1}>Set up offline speech</h1>
          <p className="obp">Download once to transcribe and dictate offline. No account needed.</p>
          <div className="list-group ob-group">
            <StatusRow title={`Parakeet TDT v3${size ? ` · ${size}` : ""}`} help="Offline speech recognition" sub={speech.status}>
              {speech.ready && <Allowed label="Ready" />}
              {(speech.statusError || speech.option?.runtime_available === false) && <Button variant="secondary" onClick={speech.reload}>Check again</Button>}
            </StatusRow>
            <StatusRow title="Speaker labels · 33 MB" help="Optional. Shows who spoke when." sub={speakerStatus}>
              {speaker === "ready" && <Allowed label="Ready" />}
              {!speech.ready && (speaker === "missing" || speaker === "failed") && (
                <label className="ob-include">
                  <input type="checkbox" checked={includeSpeakers} aria-label="Include speaker labels · 33 MB"
                    disabled={busy || saving} onChange={(event) => setIncludeSpeakers(event.currentTarget.checked)} />
                  Include
                </label>
              )}
              {speech.ready && !busy && (speaker === "missing" || speaker === "failed") && (
                <Button variant="secondary" disabled={saving} onClick={speech.downloadSpeakers}>
                  {speaker === "failed" ? "Retry speaker download" : "Download speaker labels"}
                </Button>
              )}
            </StatusRow>
            {localAi.model && (
              <StatusRow title={localAi.title} help="Optional. Polishes transcripts and writes briefs, on this Mac." sub={localAi.status}>
                {localAi.installed && <Allowed label="Ready" />}
                {!speech.ready && localAi.canPick && (
                  <label className="ob-include">
                    <input type="checkbox" checked={localAi.include} aria-label={`Include ${localAi.title}`}
                      disabled={busy || saving} onChange={(event) => localAi.setInclude(event.currentTarget.checked)} />
                    Include
                  </label>
                )}
                {speech.ready && localAi.canPick && (
                  <Button variant="secondary" disabled={saving} onClick={() => void localAi.start()}>Download Local AI</Button>
                )}
              </StatusRow>
            )}
          </div>
          {speech.fraction !== null && <progress className="ob-bar" aria-label="Downloading Parakeet" max={1} value={speech.fraction} />}
          {(busy || localAi.installing) && <p className="list-sub">{KEEP_RUNNING}</p>}
          {speech.cancel && <Button variant="ghost" disabled={speech.acting || saving} onClick={speech.cancel}>Cancel download</Button>}
          {!speech.ready && speech.option?.disk_warning && <p className="list-sub">{speech.option.disk_warning}</p>}
          {!speech.ready && speech.option?.runtime_available === false && <p className="list-sub">Reopen Parello. If the runtime is still missing, reinstall Parello.</p>}
          {speech.error && <p className="onboarding-error" role="alert">{speech.error}</p>}
          <div className="ob-speech-actions">
            {(!speech.ready || busy) && (
              <Button variant="secondary" disabled={saving} onClick={onSkip}>{busy ? "Continue in background" : "Set up later"}</Button>
            )}
            {canDownload ? <Button variant="primary" disabled={saving} onClick={() => {
              void speech.download();
              if (downloadSpeakers) void speech.downloadSpeakers();
              if (downloadLocalAi) void localAi.start();
              onSkip();
            }}>{label}</Button>
              : speech.ready && !busy ? <Button variant="primary" disabled={saving} onClick={onFinish}>Open Parello</Button> : null}
          </div>
        </section>
      </div>
    </main>
  );
}

export function DictationSetup({
  capabilities, snapshot, mode,
  onRequestMicrophone, onRequestInputMonitoring, onOpenSystemSettings, onRefreshSnapshot, onSaveShortcuts,
  onArmPractice, onDisarmPractice, onPracticeScope,
  onFinish,
}: DictationSetupProps) {
  const speechReady = capabilities?.stt.status === "ready" && capabilities.stt.language_compatible;
  const micStatus: NativePermissionStatus = snapshot?.permissions.microphone ?? "unavailable";
  const needsInputMonitoring = shortcutNeedsInputMonitoring(snapshot);
  const shortcut = mode === "shortcut";
  const [error, setError] = useState("");
  const label = snapshot?.shortcuts.label ?? "your shortcut";
  const [tryNow, setTryNow] = useState(false);
  const practiceField = useRef<HTMLTextAreaElement>(null);
  const practice = usePractice({ enabled: shortcut, onArm: onArmPractice, onDisarm: onDisarmPractice, onScope: onPracticeScope });
  const practiceStatus = {
    idle: "", failed: "", arming: "Getting practice ready…", armed: `Hold ${label} to practise.`, preparing: "Getting ready…",
    listening: "Listening…", transcribing: "Transcribing…", done: "Practice complete.",
  }[practice.status];

  async function run(action: () => Promise<unknown>, fallback: string) {
    setError("");
    try { await action(); } catch (reason) { setError(message(reason, fallback)); }
  }

  function permissionRow(section: "microphone" | "accessibility" | "input_monitoring", title: string, help: string) {
    const status = snapshot?.permissions[section] ?? "unavailable";
    if (status === "not_required") return null;
    const request = section === "microphone" && status === "not_determined" ? onRequestMicrophone
      : section === "input_monitoring" && status !== "granted" && status !== "unavailable" && status !== "restricted" ? onRequestInputMonitoring
      : null;
    return (
      <StatusRow title={title} help={help} sub={WORDS[status]}>
        {status === "granted" ? <Allowed label="Allowed" />
          : status === "restricted" ? null
          : status === "unavailable"
            ? <button type="button" className="list-btn" onClick={() => void run(onRefreshSnapshot, "Permission status could not be refreshed.")}>Refresh status</button>
            : request
              ? <button type="button" className="list-btn" aria-label={`Allow ${title}`} onClick={() => void run(request, `${title} access could not be requested.`)}>Allow</button>
              : <button type="button" className="list-btn" aria-label={`Open System Settings for ${title}`}
                onClick={() => void run(() => onOpenSystemSettings(section), "System Settings could not be opened.")}>Open System Settings</button>}
      </StatusRow>
    );
  }

  const practiceBlock = !speechReady
    ? "Download Parakeet before practising."
    : micStatus !== "granted" ? "Allow microphone access to practise."
      : !snapshot?.shortcuts.running ? "Set up your shortcut to practise." : "";
  const canPractise = practice.ready && !practiceBlock;
  // A new shortcut applies at once: go straight to trying it. Blur first, so practice starts afresh.
  useEffect(() => {
    if (!tryNow || !canPractise) return;
    setTryNow(false);
    practiceField.current?.blur();
    practiceField.current?.focus();
  }, [tryNow, canPractise]);
  return (
    <Modal open size="compact" onClose={onFinish} title={shortcut ? "Change dictation shortcut" : "Set up dictation"}
      className={shortcut ? "ed-modal" : undefined}>
      {!shortcut ? (
        <div className="dictation-modal">
          <p className="list-sub">Allow access to dictate into other apps.</p>
          <div className="list-group">
            {permissionRow("microphone", "Microphone", "Lets Parello hear you when you dictate.")}
            {permissionRow("accessibility", "Accessibility", "Lets Parello insert your dictation into the app you’re using.")}
            {needsInputMonitoring && permissionRow("input_monitoring", "Input Monitoring", "Lets Parello hear your dictation shortcut.")}
          </div>
          {error && <p className="onboarding-error" role="alert">{error}</p>}
          <div className="ob-speech-actions">
            <Button variant="primary" onClick={onFinish}>Done</Button>
          </div>
        </div>
      ) : (
        <DictationKeyRecorder value={snapshot?.shortcuts.key ?? null} onClose={onFinish}
          onSave={async (key) => { await onSaveShortcuts(key); setTryNow(true); }}
          onOpenKeyboard={() => onOpenSystemSettings("keyboard")}>
          <div className="ob-result shortcut-practice">
            <label className="list-title" htmlFor={practiceBlock ? undefined : "onboarding-practice"}>Practice dictation</label>
            {!practiceBlock && <>
              <p className="list-sub">Click in the box, hold your shortcut and speak. Release to see your words.</p>
              <textarea id="onboarding-practice" ref={practiceField} aria-describedby="onboarding-practice-help"
                value={practice.text} rows={3} readOnly disabled={!canPractise}
                onFocus={(event) => void practice.focus(event)} onBlur={() => void practice.blur()} />
              <p className="list-sub" id="onboarding-practice-help">Practice stays in this window. It isn’t pasted into apps or saved to History.</p>
            </>}
            <div className="list-sub" role="status">{practiceBlock || practiceStatus}</div>
          </div>
          {practice.error && <p className="onboarding-error" role="alert">{practice.error}</p>}
        </DictationKeyRecorder>
      )}
    </Modal>
  );
}
