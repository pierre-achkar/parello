import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { DictationKeyRecorder } from "../components/DictationKeyRecorder";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import { CheckIcon, Logo } from "../icons";
import { useLocalAiSetup } from "../hooks/useLocalAiSetup";
import type { SpeechSetup } from "../hooks/useSpeechSetup";
import type { NativePermissionStatus, NativeWorkspaceSnapshot } from "../dictation/types";
import type { DictationCapabilities } from "../types";

export interface OnboardingProps {
  speech: SpeechSetup;
  localAi: ReturnType<typeof useLocalAiSetup>;
  saving?: boolean;
  onSkip: () => void;
  onFinish: () => void;
  actionError?: string;
}

export interface DictationSetupProps {
  capabilities: DictationCapabilities | null;
  snapshot: NativeWorkspaceSnapshot | null;
  mode: "permissions" | "shortcut";
  onRequestMicrophone: () => Promise<void>;
  onRequestInputMonitoring: () => Promise<void>;
  onOpenSystemSettings: (section: "microphone" | "accessibility" | "input_monitoring") => Promise<void>;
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

export function Onboarding({ speech, localAi, saving, onSkip, onFinish, actionError }: OnboardingProps) {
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
          {speech.cancel && <Button variant="ghost" disabled={speech.acting || saving} onClick={speech.cancel}>Cancel download</Button>}
          {!speech.ready && speech.option?.disk_warning && <p className="list-sub">{speech.option.disk_warning}</p>}
          {!speech.ready && speech.option?.runtime_available === false && <p className="list-sub">Reopen Parello. If the runtime is still missing, reinstall Parello.</p>}
          {(actionError || speech.error) && <p className="onboarding-error" role="alert">{actionError || speech.error}</p>}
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
  // macOS can authorize the shortcut through Accessibility alone.
  const needsInputMonitoring = snapshot?.permissions.accessibility === "granted"
    && !snapshot.shortcuts.running && snapshot.permissions.input_monitoring !== "granted";
  const shortcut = mode === "shortcut";
  const [error, setError] = useState("");
  const [practiceStatus, setPracticeStatus] = useState("");
  const [practiceText, setPracticeText] = useState("");
  const [practiceError, setPracticeError] = useState("");
  const [practicePageReady, setPracticePageReady] = useState(false);
  const practiceField = useRef<HTMLTextAreaElement>(null);
  const practiceArm = useRef<string | null>(null);

  useEffect(() => {
    if (!shortcut) return;
    const status = {
      "parello:practice-preparing": "Getting ready…",
      "parello:practice-ready": "Listening…",
      "parello:practice-stopping": "Transcribing…",
      "parello:practice-result": "Practice complete.",
      "parello:practice-error": "",
    };
    const onPracticeEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ armId?: string; text?: string; message?: string }>).detail;
      if (!practiceArm.current || detail?.armId !== practiceArm.current) return;
      setPracticeStatus(status[event.type as keyof typeof status]);
      setPracticeError(event.type === "parello:practice-error" ? detail.message || "Couldn’t finish that dictation. Try again." : "");
      if (event.type === "parello:practice-result" && detail.text) setPracticeText(detail.text);
    };
    for (const event of Object.keys(status)) window.addEventListener(event, onPracticeEvent);
    const blurField = () => practiceField.current?.blur();
    window.addEventListener("blur", blurField);
    return () => {
      for (const event of Object.keys(status)) window.removeEventListener(event, onPracticeEvent);
      window.removeEventListener("blur", blurField);
      const id = practiceArm.current;
      practiceArm.current = null;
      if (id) void onDisarmPractice(id).catch(() => {});
    };
  }, [onDisarmPractice, shortcut]);

  useEffect(() => {
    setPracticePageReady(false);
    if (!shortcut) return;
    let current = true;
    void onPracticeScope(true).then(() => {
      if (current) setPracticePageReady(true);
    }).catch(() => {
      if (current) setPracticeError("Practice couldn’t start. Close this window and try again.");
    });
    return () => {
      current = false;
      void onPracticeScope(false).catch(() => {});
    };
  }, [shortcut, onPracticeScope]);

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

  async function armPractice() {
    const id = crypto.randomUUID();
    practiceArm.current = id;
    setPracticeError("");
    setPracticeStatus("Getting practice ready…");
    try {
      await onArmPractice(id);
      if (practiceArm.current === id) {
        setPracticeStatus((current) => current === "Getting practice ready…"
          ? `Hold ${snapshot?.shortcuts.label ?? "your shortcut"} to practise.` : current);
      }
    } catch (reason) {
      if (practiceArm.current !== id) return;
      practiceArm.current = null;
      practiceField.current?.blur();
      setPracticeStatus("");
      setPracticeError(message(reason, "Focus this field again to practise."));
    }
  }

  async function disarmPractice() {
    const id = practiceArm.current;
    practiceArm.current = null;
    setPracticeStatus("");
    setPracticeError("");
    if (id) await onDisarmPractice(id).catch(() => {});
  }

  const practiceBlock = !speechReady
    ? "Download Parakeet before practising."
    : micStatus !== "granted" ? "Allow microphone access to practise."
      : !snapshot?.shortcuts.running ? "Set up your shortcut to practise." : "";
  return (
    <Modal open size="compact" onClose={onFinish} title={shortcut ? "Dictation shortcut" : "Set up dictation"}>
      <div className="dictation-modal">
        {!shortcut ? (
          <>
            <p className="list-sub">Allow access to dictate into other apps.</p>
            <div className="list-group">
              {permissionRow("microphone", "Microphone", "Lets Parello hear you when you dictate.")}
              {permissionRow("accessibility", "Accessibility", "Lets Parello insert your dictation into the app you’re using.")}
              {needsInputMonitoring && permissionRow("input_monitoring", "Input Monitoring", "Lets Parello hear your dictation shortcut.")}
            </div>
            {error && <p className="onboarding-error" role="alert">{error}</p>}
          </>
        ) : (
          <>
            <div className="list-group">
              <div className="list-row">
                <div className="list-grow"><div className="list-title">Your shortcut</div><div className="list-sub">Select the key to change it.</div></div>
                <DictationKeyRecorder value={snapshot?.shortcuts.key ?? null} onSave={onSaveShortcuts} />
              </div>
            </div>
            <div className="ob-result shortcut-practice">
              <label className="list-title" htmlFor="onboarding-practice">Practice dictation</label>
              <p className="list-sub">Focus the field, hold your shortcut and speak. Release to see your words.</p>
              <textarea id="onboarding-practice" aria-describedby="onboarding-practice-help" ref={practiceField}
                value={practiceText} rows={3} readOnly disabled={!practicePageReady || Boolean(practiceBlock)}
                onFocus={() => void armPractice()} onBlur={() => void disarmPractice()} />
              <p className="list-sub" id="onboarding-practice-help">Practice stays in this window. It isn’t pasted into apps or saved to History.</p>
              <div className="list-sub" role="status">{practiceBlock || practiceStatus}</div>
            </div>
            {practiceError && <p className="onboarding-error" role="alert">{practiceError}</p>}
          </>
        )}
        <div className="ob-speech-actions">
          <Button variant="primary" onClick={onFinish}>Done</Button>
        </div>
      </div>
    </Modal>
  );
}
