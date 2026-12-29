/** A running recording: the card on Transcribe ("page"), and the panel that
 *  floats over every other screen, which `App` renders outside the view switch.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { nativeBridge } from "../dictation/nativeBridge";
import { ClockIcon, CopyIcon } from "../icons";
import { fmtDur } from "../format";
import { elapsedSeconds, type LiveState } from "../hooks/useLiveSession";
import type { QuietWarning } from "../hooks/useQuietStop";
import type { LiveSegment } from "../types";
import { Alert } from "./ui/Alert";

interface Bubble {
  id: string;
  text: string;
  provisional: boolean;
}

const INITIAL_WINDOW_SIZE = 100;
const MAX_WINDOW_SIZE = 200;
const WINDOW_PAGE_SIZE = 100;

/** Group stable worker segments into sentence bubbles for the live reader. */
export function toBubbles(segments: LiveSegment[]): Bubble[] {
  const bubbles: Bubble[] = [];
  let currentText = "";
  let currentId = "";
  let provisional = false;
  const flush = () => {
    const text = currentText.trim();
    // Silence decodes to stray punctuation ("al??", ",.."); it is noise, not
    // something anyone said.
    if (text && /[\p{L}\p{N}]/u.test(text)) {
      bubbles.push({ id: currentId, text, provisional });
    }
    currentText = "";
    currentId = "";
    provisional = false;
  };

  for (const segment of segments) {
    const pieces = segment.text.match(/[^.!?]+[.!?]*\s*/g) || [segment.text];
    for (const piece of pieces) {
      if (!piece.trim() && !currentText.trim()) continue;
      if (!currentText.trim() && piece.trim()) currentId = segment.id;
      currentText += piece;
      if (piece.trim()) provisional ||= segment.state === "provisional";
      if (/[.!?]\s*$/.test(piece)) flush();
    }
  }
  flush();
  return bubbles;
}

/** No-speech warning at the bottom of the window. The ticking number is not announced again. */
function QuietToast({ warning, onKeep, onStop }: { warning: QuietWarning; onKeep: () => void; onStop: () => void }) {
  const [now, setNow] = useState(Date.now());
  const { stopsAt } = warning;
  useEffect(() => {
    if (stopsAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [stopsAt]);
  const left = stopsAt === null ? 0 : Math.max(0, Math.ceil((stopsAt - now) / 1000));
  return (
    <div className="toast">
      <span className="toast__dot" />
      <span className="toast__text">
        <b>No speech for 2 minutes.</b>{" "}
        {stopsAt === null ? "Is the meeting over?"
          : <>Recording stops in <span aria-live="off">{fmtDur(left)}</span>.</>}
      </span>
      <button type="button" className="fb-btn" onClick={onStop}>Stop now</button>
      <button type="button" className="fb-btn is-primary" onClick={onKeep}>Keep recording</button>
    </div>
  );
}

/** The height each meter bar reaches at full level. */
const METER = Array.from({ length: 28 }, (_, index) => 0.45 + 0.55 * Math.abs(Math.sin(index * 1.9)));

interface Props {
  live: LiveState;
  /** Floating panel only: explains that speaker labels come after the recording. */
  speakerish?: boolean;
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  variant?: "floating" | "page";
  /** A short, dismissible reminder to tell participants; never delays the recording. */
  reminder?: boolean;
  onDismissReminder?: () => void;
  /** Set while a recording has had no speech for 2 minutes. */
  quiet?: QuietWarning | null;
  onKeep?: () => void;
}

export function LivePanel({ live, speakerish, onStop, onPause, onResume, variant = "floating", reminder, onDismissReminder, quiet, onKeep }: Props) {
  const [now, setNow] = useState(Date.now());
  const [windowRange, setWindowRange] = useState({ start: 0, end: INITIAL_WINDOW_SIZE });
  const [followingLive, setFollowingLive] = useState(true);
  const followingLiveRef = useRef(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollRestore = useRef<{ height: number; top: number } | null>(null);

  useEffect(() => {
    if (!live.ready) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [live.ready]);

  useLayoutEffect(() => {
    const segmentCount = live.segments.length;
    if (!followingLiveRef.current || segmentCount === 0) return;
    const start = Math.max(0, segmentCount - INITIAL_WINDOW_SIZE);
    setWindowRange((current) => current.start === start && current.end === segmentCount
      ? current
      : { start, end: segmentCount });
  }, [live.segments.length, live.segmentRevision]);

  const bubbles = useMemo(() => {
    const segments = live.segments.length
      ? live.segments.slice(windowRange.start, windowRange.end)
      : [
        ...(live.finalized ? [{ id: "legacy-final", start: null, end: null, text: live.finalized, state: "committed" as const }] : []),
        ...(live.draft ? [{ id: "legacy-draft", start: null, end: null, text: live.draft, state: "provisional" as const }] : []),
      ];
    return toBubbles(segments);
  }, [live.segmentRevision, live.segments, live.finalized, live.draft, windowRange.start, windowRange.end]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (scrollRestore.current) {
      const { height, top } = scrollRestore.current;
      body.scrollTop = top + body.scrollHeight - height;
      scrollRestore.current = null;
    } else if (followingLiveRef.current) {
      body.scrollTop = body.scrollHeight;
    }
  }, [windowRange.start, windowRange.end, live.segmentRevision, bubbles.length, followingLive]);

  const elapsed = elapsedSeconds(live, now);

  const copy = () => {
    const text = live.segments.map((segment) => segment.text).join("").trim()
      || [live.finalized, live.draft].filter(Boolean).join(" ").trim();
    if (text) navigator.clipboard.writeText(text).catch(() => {});
  };

  const showEarlier = () => {
    if (windowRange.start === 0) return;
    followingLiveRef.current = false;
    setFollowingLive(false);
    const body = bodyRef.current;
    if (body) scrollRestore.current = { height: body.scrollHeight, top: body.scrollTop };
    const visibleCount = windowRange.end - windowRange.start;
    const start = Math.max(0, windowRange.start - WINDOW_PAGE_SIZE);
    const end = visibleCount < MAX_WINDOW_SIZE
      ? windowRange.end
      : Math.max(start, windowRange.end - WINDOW_PAGE_SIZE);
    setWindowRange({ start, end });
  };

  const returnToLive = () => {
    followingLiveRef.current = true;
    setFollowingLive(true);
    const segmentCount = live.segments.length;
    setWindowRange({
      start: Math.max(0, segmentCount - INITIAL_WINDOW_SIZE),
      end: segmentCount,
    });
  };

  const onTranscriptScroll = () => {
    const body = bodyRef.current;
    if (!body) return;
    const atLiveEdge = body.scrollHeight - body.clientHeight - body.scrollTop <= 24;
    followingLiveRef.current = atLiveEdge;
    setFollowingLive(atLiveEdge);
  };

  const visibleBubbles = bubbles.slice(-MAX_WINDOW_SIZE);
  const catchingUp = live.lagSeconds !== null && live.lagSeconds > 1
    ? `Catching up · ${live.lagSeconds.toFixed(1)} s behind` : null;
  const paused = live.pausedAt !== null;

  const consent = reminder && (
    <div className="live-reminder" role="status">
      <span>Tell participants you're recording.</span>
      <button type="button" className="list-btn is-plain" onClick={onDismissReminder}>Dismiss</button>
    </div>
  );
  // System audio that never started is not a source; one that stopped later is.
  const sources = Object.entries(live.sourceLabels).filter(([source]) => !live.microphoneOnly || source === "microphone");
  const microphoneOnly = live.microphoneOnly && (
    <Alert tone="warn" title="Only your microphone is recorded" actions={
      <button type="button" className="fb-btn is-primary"
              onClick={() => { void nativeBridge.openSettings("system_audio").catch(() => {}); }}>Open System Settings</button>
    }>macOS hasn’t allowed Parello to record system audio.</Alert>
  );
  const sourceStopped = live.sourceStopped && (
    <Alert tone="warn" title={live.sourceStopped.title}>{live.sourceStopped.text}</Alert>
  );
  // Always mounted, so a warning that appears is announced; in the body, so an open dialog cannot cover it.
  const quietSlot = createPortal(
    <div className="toast-slot" role="status">
      {quiet && !live.stopping && onKeep && <QuietToast warning={quiet} onKeep={onKeep} onStop={onStop} />}
    </div>, document.body,
  );
  const buttons = (
    <>
      <button className="list-btn" type="button" disabled={!live.ready} onClick={paused ? onResume : onPause}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          {paused ? <path d="M8 5v14l11-7z" />
            : <><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></>}
        </svg>
        {paused ? "Resume" : "Pause"}
      </button>
      <button className="rec-stop" type="button" disabled={!live.ready} onClick={onStop}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
        {live.stopping ? "Stopping…" : "Stop and transcribe"}
      </button>
    </>
  );
  const older = windowRange.start > 0 && (
    <button className="lp-older" type="button" onClick={showEarlier}>Show earlier transcript</button>
  );

  if (variant === "page") {
    const loudness = Math.min(1, Math.max(0, ...Object.values(live.levels)) * 4);
    return (
      <section aria-label="Live recording" className={`rec-live${paused ? " is-paused" : ""}`}>
        <div className="rec-live__top">
          <span className="rec-live__dot" aria-hidden="true" />
          <span className="rec-live__state">
            {live.stopping ? "Saving the recording…" : paused ? "Paused" : live.ready ? "Recording" : "Starting…"}
          </span>
          <div className="rec-live__meter" aria-hidden="true">
            {METER.map((height, index) => (
              <i key={index} style={{ transform: `scaleY(${Math.max(0.08, loudness * height)})` }} />
            ))}
          </div>
          <span className="rec-live__time">{fmtDur(elapsed).padStart(5, "0")}</span>
        </div>
        {microphoneOnly}
        {sourceStopped}
        {consent}
        <div className="rec-live__main">
          <div className="rec-live__text" ref={bodyRef} onScroll={onTranscriptScroll}
               role="log" aria-label="Live transcript" tabIndex={0}>
            {older}
            {visibleBubbles.map((bubble) => (
              <p key={bubble.id} className={bubble.provisional ? "is-draft" : undefined}>{bubble.text}</p>
            ))}
          </div>
          {!followingLive && (
            <button className="rec-live__back" type="button"
                    onClick={() => { bodyRef.current?.focus({ preventScroll: true }); returnToLive(); }}>
              <span aria-hidden="true">↓</span> Return to live
            </button>
          )}
        </div>
        <div className="rec-live__foot">
          <span className="rec-live__source">{sources.map(([, label]) => label).join(" + ")}</span>
          <div className="rec-live__note" role="status">
            {live.notice || (live.stopping ? null : catchingUp ?? (live.transcriptionReady ? null : "Starting live transcription…"))}
          </div>
          <div className="rec-live__btns">{buttons}</div>
        </div>
        {quietSlot}
      </section>
    );
  }

  return (
    <div className="live-panel">
      {microphoneOnly}
      {sourceStopped}
      {consent}
      {quietSlot}
      <div className="lp-title">{paused ? "Paused" : "Live recording"}</div>
      <div className="lp-meta">
        <span className="clock"><ClockIcon /><b>{fmtDur(elapsed) || "0:00"}</b></span>
        <div className="level-list" aria-label="Audio source levels">
          {sources.map(([source, label]) => (
            <div className="source-level" key={source} aria-label={`${label} level`}>
              <span>{label === "Microphone" ? "Mic" : label}</span>
              <div className="level"><i style={{ width: `${Math.min(100, Math.round((live.levels[source] || 0) * 400))}%` }} /></div>
            </div>
          ))}
        </div>
        <button className="lp-icon" title="Copy the transcript so far" onClick={copy}>
          <CopyIcon />
        </button>
      </div>
      <div className="lp-notice">
        When you stop, Parello re-transcribes this with the full model
        {speakerish
          ? ". Speaker labels are added after recording as estimates; live speaker labels are not available yet."
          : "."}
      </div>
      {live.modelTag && <div className="lp-model">{live.modelTag}</div>}
      <div className="lp-status" role="status" aria-live="polite">
        {live.notice || catchingUp || (live.transcriptionReady ? "Live transcription" : "Starting live transcription…")}
      </div>
      <div className="lp-body" ref={bodyRef} onScroll={onTranscriptScroll} aria-label="Live transcript">
        {older}
        {visibleBubbles.length === 0 ? (
          <span className="placeholder">{paused ? "Nothing is being recorded." : "Listening…"}</span>
        ) : visibleBubbles.map((bubble) => (
          <div key={bubble.id} className={`bub${bubble.provisional ? " draft" : ""}`}>{bubble.text}</div>
        ))}
      </div>
      {!followingLive && <button type="button" className="lp-return" onClick={returnToLive}>Return to live</button>}
      <div className="lp-foot rec-live__btns">{buttons}</div>
    </div>
  );
}
