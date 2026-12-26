/** The first-start tour: six steps from "Hi" to Home. Whoever finished setup once never sees it again. */

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";

import { NotEnoughSpace } from "../components/NotEnoughSpace";
import { Alert } from "../components/ui/Alert";
import { bindingText, FN_NOTE } from "../dictation/binding";
import type { NativePermissionStatus } from "../dictation/types";
import type { useLocalAiSetup } from "../hooks/useLocalAiSetup";
import { usePractice } from "../hooks/usePractice";
import { useRecheck } from "../hooks/useRecheck";
import type { SpeechSetup } from "../hooks/useSpeechSetup";
import { KEEP_RUNNING } from "../models/preparationState";
import { greeting } from "./Home";
import { shortcutNeedsInputMonitoring, type DictationSetupProps } from "./Onboarding";

export interface TourProps extends Pick<DictationSetupProps, "snapshot" | "onRequestMicrophone" | "onRequestInputMonitoring"
  | "onOpenSystemSettings" | "onRefreshSnapshot" | "onArmPractice" | "onDisarmPractice" | "onPracticeScope"> {
  speech: SpeechSetup;
  localAi: ReturnType<typeof useLocalAiSetup>;
  name: string;
  onSaveName: (name: string) => Promise<void>;
  /** Saves setup. The caller answers with `leaving` when it worked and `actionError` when it did not. */
  onFinish: () => void;
  actionError?: string;
  /** The way into the app when setup cannot be saved. */
  onOpenAnyway?: () => void;
  /** Setup is saved and Home is underneath: fly to the logo, then call `onLeft`. */
  leaving?: boolean;
  onLeft?: () => void;
}

const STEPS = [1, 2, 3, 4, 5, 6];
const STEP_KEY = "parello.tour";
const SPEAKERS_KEY = "parello.tour.speakers";
const WAIT_MS = 60_000;
const FLIGHT_MS = 1250;
const TIP_MS = 3600;

function read(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string | null) {
  try { value === null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, value); } catch { /* storage unavailable */ }
}
const storedStep = () => STEPS.find((n) => String(n) === read(STEP_KEY)) ?? 1;
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
const message = (reason: unknown, fallback: string) => (reason instanceof Error ? reason.message : fallback);

const Tick = ({ size = 14, width = 3 }: { size?: number; width?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
);

const Bird = () => (
  <>
    <img className="on-wing on-wing-l" src="/parrot-wing-l.svg" alt="" width="140" height="159" />
    <img className="on-wing on-wing-r" src="/parrot-wing-r.svg" alt="" width="140" height="159" />
    <img src="/parrot-front-body.svg" alt="" width="140" height="159" />
  </>
);

const COLORS = ["#0f7c80", "#ffa530", "#5fdcd2", "#e0620a", "#bdf7ea", "#ff7f96"];
const CONFETTI = Array.from({ length: 28 }, (_, i) => {
  const angle = (i / 28) * Math.PI * 2, distance = 120 + (i * 37) % 110;
  return {
    "--x": `${Math.round(Math.cos(angle) * distance * 1.6)}px`, "--y": `${Math.round(Math.sin(angle) * distance - 90)}px`,
    "--r": `${(i * 97) % 540 - 270}deg`, background: COLORS[i % COLORS.length], animationDelay: `${0.72 + (i % 5) * 0.03}s`,
    ...(i % 3 === 0 && { width: 7, height: 7, borderRadius: "50%" }),
  } as CSSProperties;
});

/** Where the bird lands. Offsets, because Home is still fading in and a measured box would be scaled. */
function logoCentre() {
  const logo = document.querySelector<HTMLElement>(".sidebar .parello-mark");
  if (!logo) return { x: 29, y: 34 };
  let x = logo.offsetWidth / 2, y = logo.offsetHeight / 2;
  for (let node: HTMLElement | null = logo; node; node = node.offsetParent as HTMLElement | null) {
    x += node.offsetLeft;
    y += node.offsetTop;
  }
  return { x, y };
}

/** "0.3 of 2.5 GB", with the time left once five seconds of progress tell the speed. */
function useProgressText(fraction: number | null, size: string | null | undefined) {
  const start = useRef<{ at: number; fraction: number } | null>(null);
  if (fraction === null) start.current = null;
  else if (!start.current || fraction < start.current.fraction) start.current = { at: Date.now(), fraction };
  // At 100 % the files are still being checked.
  if (fraction === null || fraction >= 1 || !start.current) return "";
  const done = size ? `${(Number.parseFloat(size) * fraction).toFixed(1)} of ${size}` : `${Math.floor(fraction * 100)}%`;
  const elapsed = Date.now() - start.current.at, gained = fraction - start.current.fraction;
  if (elapsed < 5000 || gained <= 0) return done;
  return `${done} · about ${Math.ceil((1 - fraction) / (gained / elapsed) / 60_000)} min left`;
}

function PermissionRow({ id, name, why, status, action, label, answersAtOnce, onError }: {
  id: string; name: string; why: string; status: NativePermissionStatus; action: () => Promise<unknown>; label: string;
  /** The action ends with the user's answer; otherwise the answer comes from System Settings. */
  answersAtOnce: boolean; onError: (text: string) => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const granted = status === "granted";
  useEffect(() => {
    if (!waiting) return;
    if (granted) { setWaiting(false); return; }
    const timer = window.setTimeout(() => setWaiting(false), WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, granted]);

  async function ask(event: MouseEvent<HTMLButtonElement>) {
    // The button goes away; keep the focus in its row.
    event.currentTarget.closest("li")?.focus();
    onError("");
    setWaiting(true);
    try {
      await action();
      if (answersAtOnce) setWaiting(false);
    } catch (reason) {
      setWaiting(false);
      onError(message(reason, `${name} could not be opened.`));
    }
  }

  return (
    <li tabIndex={-1}>
      <span className={`on-check${granted ? " is-on" : ""}`} aria-hidden="true"><Tick size={13} width={3.2} /></span>
      <div className="on-perm-copy">
        <strong id={id}>{name}</strong>
        <div className="on-sub">{status === "restricted" ? "Restricted by macOS on this Mac." : why}</div>
      </div>
      {granted ? <span className="on-ok">Allowed</span>
        : waiting ? <span className="on-waiting"><i />Waiting for macOS…</span>
          : status !== "restricted" && <button className="on-perm-btn" type="button" aria-describedby={id} onClick={(event) => void ask(event)}>{label}</button>}
    </li>
  );
}

export function Tour({
  speech, localAi, snapshot, name, onSaveName, onRequestMicrophone, onRequestInputMonitoring, onOpenSystemSettings,
  onRefreshSnapshot, onArmPractice, onDisarmPractice, onPracticeScope, onFinish, actionError, onOpenAnyway, leaving = false, onLeft,
}: TourProps) {
  const [step, setStep] = useState(storedStep);
  const stepNow = useRef(step);
  const heading = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState("");
  useEffect(() => { heading.current?.focus(); }, [step]);

  const startDownload = useRef(false);
  function go(next: number) {
    if (leaving) return;
    startDownload.current = step === 1 && next === 2;
    store(STEP_KEY, String(next));
    stepNow.current = next;
    setError("");
    setStep(next);
  }

  const shortcut = snapshot?.shortcuts.label ?? "your shortcut";
  const permissions = snapshot?.permissions;
  const microphone = permissions?.microphone ?? "unavailable";
  const accessibility = permissions?.accessibility ?? "unavailable";
  const needsInputMonitoring = shortcutNeedsInputMonitoring(snapshot);
  const missing = [
    microphone !== "granted" && "Microphone", accessibility !== "granted" && accessibility !== "not_required" && "Accessibility",
    needsInputMonitoring && "Input Monitoring",
  ].filter(Boolean);
  const allowed = missing.length === 0;
  // Once asked for, it stays in the list and gets its tick.
  const askedInputMonitoring = useRef(false);
  if (needsInputMonitoring) askedInputMonitoring.current = true;
  const showInputMonitoring = needsInputMonitoring || (askedInputMonitoring.current && permissions?.input_monitoring === "granted");
  const dictationReady = speech.ready && allowed && snapshot?.shortcuts.running === true;

  // Step 2: the speech model. Only the user's click starts it, never a reload.
  const downloading = speech.busy || speech.acting;
  const spaceWarning = !speech.ready && !downloading ? speech.option?.disk_warning : null;
  const cannotStart = Boolean(speech.statusError || speech.option?.runtime_available === false || spaceWarning);
  useEffect(() => {
    if (!startDownload.current || step !== 2 || !speech.option || downloading || cannotStart) return;
    startDownload.current = false;
    if (!speech.ready && !speech.retry) void speech.download();
  });
  function setUpSpeech(run: () => unknown) {
    heading.current?.focus(); // the button is about to be switched off
    void run();
  }
  const progress = useProgressText(speech.busy ? speech.fraction : null, speech.option?.size_label);
  const percent = speech.ready ? 100 : speech.fraction === null ? null : Math.round(speech.fraction * 100);
  useRecheck(step === 2 && Boolean(spaceWarning), async () => speech.reload());

  // Speaker labels follow the speech model, unless they were switched off before.
  const [wantSpeakers, setWantSpeakers] = useState(() => read(SPEAKERS_KEY) !== "off");
  const speakers = speech.speakers?.status;
  const speakersBusy = speakers === "downloading" || speech.speakerRequest;
  const sawDownload = useRef(false);
  const askedSpeakers = useRef(false);
  useEffect(() => {
    if (speech.busy) sawDownload.current = true;
    if (askedSpeakers.current || !wantSpeakers || speakers !== "missing") return;
    // A model that was there from the start leaves the choice open until the user goes on.
    if (speech.ready ? step > 2 || sawDownload.current : leaving && speech.busy) {
      askedSpeakers.current = true;
      void speech.downloadSpeakers();
    }
  });
  function chooseSpeakers(on: boolean) {
    setWantSpeakers(on);
    store(SPEAKERS_KEY, on ? null : "off");
    if (on && speakers === "failed") void speech.downloadSpeakers();
  }
  async function startLocalAi() {
    localAi.setInclude(true);
    await localAi.start();
    localAi.setInclude(false); // from here on `installing` or the error in `status` tells
  }

  const [tip, setTip] = useState(0);
  useEffect(() => {
    if (step !== 2 || reducedMotion()) return;
    const timer = window.setInterval(() => setTip((n) => (n + 1) % 3), TIP_MS);
    return () => window.clearInterval(timer);
  }, [step]);
  const [tipTitle, tipText] = [
    [`Hold ${shortcut} anywhere.`, "Mail, Notes, Slack: I type straight into the app you are using."],
    ["Say “meeting link”.", "Inserts turn a short phrase into text you saved, like a link or your address."],
    ["Names come out right.", "If dictation gets a name wrong, add the fix to Vocabulary once."],
  ][tip];

  // Step 3: System Settings can be open beside Parello, so do not wait for the focus alone.
  useRecheck(step === 3 && !allowed, onRefreshSnapshot);

  // Step 4: practice
  const practiceBlock = !speech.ready
    ? downloading ? "My speech model is still downloading. You can skip this and practise later." : "Practice needs my speech model. You can skip this for now."
    : microphone !== "granted" ? "Allow microphone access to practise, or skip this for now."
      : !snapshot?.shortcuts.running ? "Your shortcut isn’t working yet. You can skip this and set it up later." : "";
  const practising = step === 4 && !practiceBlock;
  const practice = usePractice({ enabled: practising, onArm: onArmPractice, onDisarm: onDisarmPractice, onScope: onPracticeScope });
  const field = useRef<HTMLTextAreaElement>(null);
  const practiceReady = practising && practice.ready;
  useEffect(() => {
    if (!practiceReady) return;
    // Only when the user is not somewhere else on the page.
    const focusField = () => {
      if (document.activeElement === document.body || document.activeElement === heading.current) field.current?.focus();
    };
    focusField();
    window.addEventListener("focus", focusField);
    return () => window.removeEventListener("focus", focusField);
  }, [practiceReady]);
  const listening = practice.status === "listening";
  const listenLabel = listening ? "Listening" : practice.status === "transcribing" ? "Transcribing…"
    : !practice.ready || practice.status === "arming" || practice.status === "preparing" ? "Getting ready…" : `Hold ${shortcut}`;

  // Step 5: the name
  const [draft, setDraft] = useState<string | null>(null);
  const savingName = useRef(false);
  const shownName = (draft ?? name).trim();
  async function saveName() {
    if (savingName.current) return;
    if (shownName !== name) {
      savingName.current = true;
      setError("");
      try { await onSaveName(shownName); }
      catch (reason) {
        if (stepNow.current === 5) setError(message(reason, "Your name could not be saved."));
        return;
      } finally { savingName.current = false; }
    }
    if (stepNow.current === 5) go(6);
  }

  // Step 6: finish once, but allow another try after an error
  const finishing = useRef(false);
  useEffect(() => { if (actionError) finishing.current = false; }, [actionError]);
  function finish() {
    if (finishing.current) return;
    finishing.current = true;
    onFinish();
  }
  const [jump, setJump] = useState(0);
  const flyer = useRef<HTMLDivElement>(null);
  const [travel, setTravel] = useState<CSSProperties | null>(null);
  const left = useRef(onLeft);
  left.current = onLeft;
  useLayoutEffect(() => {
    if (!leaving) return;
    store(STEP_KEY, null);
    store(SPEAKERS_KEY, null);
    const box = flyer.current?.getBoundingClientRect();
    if (!box || reducedMotion()) { left.current?.(); return; }
    const logo = logoCentre();
    setTravel({
      left: Math.round(box.left), top: Math.round(box.top),
      "--dx": `${Math.round(logo.x - (box.left + box.width / 2))}px`, "--dy": `${Math.round(logo.y - (box.top + box.height / 2))}px`,
    } as CSSProperties);
    const timer = window.setTimeout(() => left.current?.(), FLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const title = (text: string) => <h1 className="on-h" id="on-title" ref={heading} tabIndex={-1} aria-describedby="on-step">{text}</h1>;
  const problem = (text?: string) => text && <p className="onboarding-error" role="alert">{text}</p>;
  const link = (text: string, onClick: () => void) => <button className="on-link" type="button" onClick={onClick}>{text}</button>;

  let content: ReactNode;
  if (step === 1) content = (
    <>
      <img className="on-hero" src="/parrot-front.svg" alt="Parello, the parrot" width="150" height="170" />
      {title("Hi, I'm Parello.")}
      <p className="on-p">I write down your meetings and type what you dictate. Everything happens right here on your Mac, and I tell no one.</p>
      <ul className="on-promises">
        <li>No account</li>
        <li>Works offline</li>
        <li>Your files stay yours</li>
      </ul>
      <div className="on-actions">
        <button className="on-cta" type="button" onClick={() => go(2)}>Let's get started</button>
        <span className="on-sub">Setup takes about 3 minutes.</span>
      </div>
    </>
  );
  else if (step === 2) content = (
    <>
      {title("Teach me to listen")}
      <p className="on-p">I download my speech model once. After that, nothing ever leaves your Mac.</p>
      <div className="on-card">
        <div className="on-row">
          <div>
            <strong>Speech model · {speech.option?.label ?? "Parakeet TDT v3"}</strong>
            <div className="on-sub">{speech.ready ? `${speech.option?.size_label ?? "Installed"} · ready on this Mac` : progress || speech.status}</div>
          </div>
          {speech.ready && <span className="on-ok"><Tick />Ready</span>}
        </div>
        <div className="on-bar" role="progressbar" aria-label="Speech model download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
          <i style={{ width: `${percent ?? 0}%` }} />
        </div>
      </div>
      <span className="on-sr" role="status">{speech.ready ? "The speech model is on this Mac." : ""}</span>
      {!speech.ready && speech.error && <Alert tone="error" title={speech.statusError ? "Couldn’t check the speech model" : "Couldn’t download the speech model"}>{speech.error}</Alert>}
      {spaceWarning && <NotEnoughSpace model={speech.option!.label}>{spaceWarning}</NotEnoughSpace>}
      {speech.option?.runtime_available === false && (
        <Alert tone="error" title="Speech runtime not installed">Reopen Parello. If the runtime is still missing, reinstall Parello.</Alert>
      )}
      <ul className="on-opt">
        {(speech.speakers || !speech.option) && (
          <li>
            <label>
              <span>
                Speaker labels · 33 MB
                {speakersBusy ? <span className="on-sub">Downloading…</span>
                  : speakers === "failed" && <span className="on-sub">Couldn’t download. Switch it on to try again.</span>}
              </span>
              <span className="sw">
                <input type="checkbox" checked={speakers === "ready" || speakersBusy || (speakers !== "failed" && wantSpeakers)}
                  disabled={speakers === "ready" || speakersBusy} onChange={(event) => chooseSpeakers(event.currentTarget.checked)} />
                <span />
              </span>
            </label>
          </li>
        )}
        {localAi.model && (
          <li>
            <label>
              <span>
                Local AI for briefs{localAi.size && ` · ${localAi.size}`}
                {["", "Checking…", "Not downloaded"].includes(localAi.status)
                  ? localAi.why && <span className="on-sub">{localAi.why}</span>
                  : <span className="on-sub">{localAi.status}</span>}
              </span>
              <span className="sw">
                <input type="checkbox" checked={localAi.installed || localAi.installing || localAi.include}
                  disabled={!localAi.canPick || localAi.include} onChange={() => void startLocalAi()} />
                <span />
              </span>
            </label>
          </li>
        )}
      </ul>
      <p className="on-note">Optional. You can add both later: speaker labels from Home, local AI in Settings › Models.</p>
      <div className="on-tip">
        <img className="on-tip-mark" src="/parrot-front.svg" alt="" width="26" height="30" />
        <span><b>{tipTitle}</b> {tipText}</span>
      </div>
      <div className="on-actions">
        {speech.ready ? <button className="on-cta" type="button" onClick={() => go(3)}>Continue</button>
          : downloading ? <button className="on-cta" type="button" disabled>Downloading…</button>
            : cannotStart ? <button className="on-cta" type="button" onClick={() => setUpSpeech(speech.reload)}>Check again</button>
              : !speech.option ? <button className="on-cta" type="button" disabled>Checking…</button>
                : <button className="on-cta" type="button" onClick={() => setUpSpeech(speech.download)}>{speech.retry ? "Retry" : "Download"}</button>}
        {!speech.ready && link(downloading ? "Continue in the background" : "Set up later", () => go(3))}
        {downloading && <p className="on-note">{KEEP_RUNNING}</p>}
      </div>
    </>
  );
  else if (step === 3) content = (
    <>
      {title("Let me hear you")}
      <p className="on-p">macOS asks you to switch these on yourself. Each one ticks off here as soon as it's allowed.</p>
      <ul className="on-perms">
        <PermissionRow id="on-microphone" name="Microphone" why="So I can hear your meetings and dictation." status={microphone} onError={setError}
          {...(microphone === "unavailable" ? { action: onRefreshSnapshot, label: "Check again", answersAtOnce: true }
            : microphone === "not_determined" ? { action: onRequestMicrophone, label: "Allow", answersAtOnce: true }
              : { action: () => onOpenSystemSettings("microphone"), label: "Open System Settings", answersAtOnce: false })} />
        {accessibility !== "not_required" && (
          <PermissionRow id="on-accessibility" name="Accessibility" why="So I can type into other apps." status={accessibility} onError={setError}
            {...(accessibility === "unavailable" ? { action: onRefreshSnapshot, label: "Check again", answersAtOnce: true }
              : { action: () => onOpenSystemSettings("accessibility"), label: "Open System Settings", answersAtOnce: false })} />
        )}
        {showInputMonitoring && (
          <PermissionRow id="on-input" name="Input Monitoring" why={`So I notice when you hold ${shortcut}.`} status={permissions!.input_monitoring}
            onError={setError} action={onRequestInputMonitoring} label="Allow" answersAtOnce={false} />
        )}
      </ul>
      <span className="on-sr" role="status">
        {[microphone === "granted" && "Microphone allowed.", accessibility === "granted" && "Accessibility allowed.",
          showInputMonitoring && !needsInputMonitoring && "Input Monitoring allowed."].filter(Boolean).join(" ")}
      </span>
      <div className="on-actions">
        {problem(error)}
        <button className="on-cta" type="button" disabled={!allowed} aria-describedby={allowed ? undefined : "on-why"} onClick={() => go(4)}>Continue</button>
        {!allowed && <span className="on-sr" id="on-why">Still needed: {missing.join(", ")}.</span>}
        {!allowed && link("Skip dictation for now", () => go(5))}
      </div>
    </>
  );
  else if (step === 4) content = (
    <>
      {title("Now say something")}
      <p className="on-p" id="on-how">Hold <b>{shortcut}</b> and talk. Let go, and your words are typed wherever your cursor is.</p>
      <textarea className="on-sr" ref={field} aria-label="Practice dictation" aria-describedby="on-step on-how" value="" readOnly
        disabled={!practiceReady} onFocus={(event) => void practice.focus(event)} onBlur={() => void practice.blur()} />
      <div className={`on-field${listening ? " is-live" : ""}`} aria-live="polite"
        onMouseDown={(event) => { event.preventDefault(); field.current?.focus(); }}>
        {!practice.text && <span className="on-ph">Your words will appear here…</span>}
        <span>{practice.text}</span>{listening && <span className="on-caret" />}
      </div>
      <div className="on-hold">
        <span className={`on-key${listening ? " is-down" : ""}`} aria-hidden="true">{snapshot ? bindingText(snapshot.shortcuts.key) : "fn"}</span>
        {practiceReady && practice.status === "idle"
          ? <button className="on-perm-btn" type="button" onClick={() => field.current?.focus()}>Start practice</button>
          : practising && (
            <span className={`on-listen${listening ? "" : " is-idle"}`} role="status">
              <span className="on-wave" aria-hidden="true"><i /><i /><i /><i /></span>
              {listenLabel}
            </span>
          )}
      </div>
      <div className="on-local"><span>Transcribed on this Mac · 0 bytes sent</span></div>
      {practiceBlock ? <p className="on-note" id="on-why">{practiceBlock}</p> : snapshot?.shortcuts.key === "fn" && (
        <p className="on-note">
          {FN_NOTE}{" "}
          <button type="button" className="list-btn is-plain" style={{ padding: 0 }} onClick={() => {
            setError("");
            onOpenSystemSettings("keyboard").catch((reason) => setError(message(reason, "System Settings could not be opened.")));
          }}>Open Keyboard</button>
        </p>
      )}
      <div className="on-actions">
        {problem(error || (practice.error && (practice.ready ? practice.error : "Practice couldn’t start. You can skip it for now.")))}
        <button className="on-cta" type="button" disabled={!practice.text} aria-describedby={practice.text ? undefined : "on-why"} onClick={() => go(5)}>Sounds right</button>
        {!practice.text && !practiceBlock && <span className="on-sr" id="on-why">Practise once first, or skip this.</span>}
        {link("Skip", () => go(5))}
      </div>
    </>
  );
  else if (step === 5) content = (
    <>
      <img className="on-hero is-small" src="/parrot-front.svg" alt="" width="96" height="109" />
      {title("What should I call you?")}
      <p className="on-p">So I can say hello properly. Your name stays on this Mac, like everything else.</p>
      <label className="on-name">
        <span className="on-sr">Your first name</span>
        <input type="text" autoComplete="given-name" placeholder="Your first name" maxLength={30} value={draft ?? name}
          onChange={(event) => setDraft(event.currentTarget.value.replace(/\s+/g, " ").replace(/^ /, ""))}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void saveName(); } }} />
      </label>
      <p className="on-note">{shownName ? `I'll greet you with “${greeting(new Date().getHours(), shownName)}”` : "Optional. You can leave it empty."}</p>
      <div className="on-actions">
        {problem(error)}
        <button className="on-cta" type="button" onClick={() => void saveName()}>{error ? "Try again" : shownName ? "Continue" : "Skip"}</button>
        {error && link("Continue without a name", () => { setDraft(null); go(6); })}
      </div>
    </>
  );
  else content = (
    <>
      <div className="on-stage">
        <Fragment key={jump}>
          <div className="on-confetti" aria-hidden="true">{CONFETTI.map((style, i) => <i key={i} style={style} />)}</div>
          <span className="on-shadow" aria-hidden="true" />
          <div className={`on-flyer${travel ? " is-gone" : ""}`} ref={flyer} role="img" aria-label="Parello hops for joy"><Bird /></div>
        </Fragment>
        <button className="on-again" type="button" onClick={() => setJump((n) => n + 1)} aria-label="Make Parello jump again" />
      </div>
      {title(shownName ? `You're all set, ${shownName}!` : "You're all set!")}
      <p className="on-p">{dictationReady ? `Hold ${shortcut} in any app to dictate, or start a recording from Transcribe. I'll be listening, and only for you.`
        : speech.ready ? "Start a recording from Transcribe. When you want to dictate, finish the setup on the Dictation screen."
          : downloading ? "My speech model is still downloading. Home shows you how far it is."
            : "I still need my speech model. You can finish speech setup on Home."}</p>
      <div className="on-summary">
        {[speech.ready && "Speech model ready", speakers === "ready" && "Speaker labels on", localAi.installed && "Local AI ready",
          dictationReady && "Dictation ready"].map((text) => text && <span key={text}><Tick />{text}</span>)}
      </div>
      <div className="on-actions">
        {problem(actionError)}
        <button className="on-cta is-beak" type="button" onClick={finish}>Open Parello</button>
        {actionError && onOpenAnyway && link("Open Parello anyway", onOpenAnyway)}
        {link("Start the tour again", () => go(1))}
      </div>
    </>
  );

  const stepLabel = `Step ${step} of ${STEPS.length}`;
  return (
    <>
      <div className={`on${leaving ? " is-leaving" : ""}`} role="dialog" aria-modal="true" aria-labelledby="on-title">
        <div className="on-top">
          {step > 1 && step < 6
            // Whoever skipped dictation goes back to the permissions, not to practice.
            ? <button className="on-back" type="button" onClick={() => go(step === 5 && !allowed ? 3 : step - 1)}>‹ Back</button>
            : <span className="on-back" aria-hidden="true" />}
          <div className="on-dots" role="img" aria-label={stepLabel}>
            {STEPS.map((n) => <span key={n} className={`on-dot${n === step ? " is-now" : n < step ? " is-done" : ""}`} />)}
          </div>
          <span className="on-step" id="on-step">{stepLabel}</span>
        </div>
        <div className="on-body"><div className="on-in" key={step}>{content}</div></div>
      </div>
      {travel && (
        <div className="on-travel" style={travel} aria-hidden="true">
          <div className="on-tv-front"><Bird /></div>
          <img className="on-tv-side" src="/parrot-side.svg" alt="" width="140" height="159" />
        </div>
      )}
    </>
  );
}
