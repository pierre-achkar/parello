/** The floating panel shown while a recording is running.
 *
 *  Rendered by `App` outside the view switch, so it stays up through
 *  navigation.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ClockIcon, CopyIcon } from "../icons";
import { fmtDur } from "../format";
import type { LiveState } from "../hooks/useLiveSession";
import type { QuietWarning } from "../hooks/useQuietStop";
import type { LiveSegment } from "../types";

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

/** Make the live page visibly provisional without changing copied or saved text. */
function liveDraftDisplay(text: string): string {
  return text.toLowerCase().replace(/[.,!?;:…]+/gu, "").replace(/\s+/gu, " ").trim();
}

/** No-speech warning. The alert is announced once; the ticking number is not re-announced. */
function QuietBanner({ warning, onKeep, onStop }: { warning: QuietWarning; onKeep: () => void; onStop: () => void }) {
  const [now, setNow] = useState(Date.now());
  const { stopsAt } = warning;
  useEffect(() => {
    if (stopsAt === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [stopsAt]);
  const left = stopsAt === null ? 0 : Math.max(0, Math.ceil((stopsAt - now) / 1000));
  return (
    <div className="live-reminder" role="alert">
      <span>
        No one has spoken for 2 minutes. Is the meeting over?{" "}
        {stopsAt !== null && (
          <>Recording stops in <span aria-live="off">{fmtDur(left)}</span> unless someone speaks.</>
        )}
      </span>
      <span>
        <button type="button" className="list-btn" onClick={onKeep}>Keep recording</button>{" "}
        <button type="button" className="list-btn is-plain" onClick={onStop}>Stop now</button>
      </span>
    </div>
  );
}

interface Props {
  live: LiveState;
  speakerish: boolean;
  onStop: () => void;
  variant?: "floating" | "page";
  /** A short, dismissible reminder to tell participants; never delays the recording. */
  reminder?: boolean;
  onDismissReminder?: () => void;
  /** Set while a recording has had no speech for 2 minutes. */
  quiet?: QuietWarning | null;
  onKeep?: () => void;
}

export function LivePanel({ live, speakerish, onStop, variant = "floating", reminder, onDismissReminder, quiet, onKeep }: Props) {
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
  }, [windowRange.start, windowRange.end, live.segmentRevision, bubbles.length]);

  const elapsed = live.startedAt ? Math.floor((now - live.startedAt) / 1000) : 0;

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
  const lagStatus = live.lagSeconds !== null && live.lagSeconds > 1
    ? `Catching up · ${live.lagSeconds.toFixed(1)} s behind`
    : live.transcriptionReady ? "Live transcription" : "Starting live transcription…";

  return (
    <div className={`live-panel${variant === "page" ? " live-panel--page" : ""}`}>
      {reminder && (
        <div className="live-reminder" role="status">
          <span>Tell participants you're recording.</span>
          <button type="button" className="list-btn is-plain" onClick={onDismissReminder}>Dismiss</button>
        </div>
      )}
      {quiet && !live.stopping && onKeep && <QuietBanner warning={quiet} onKeep={onKeep} onStop={onStop} />}
      {variant === "page" ? (
        <>
          <div className="live-page-head">
            <div className="live-page-status">
              <span className="live-mark" aria-hidden="true"><i /><i /><i /><i /></span>
              <div><strong>{fmtDur(elapsed) || "0:00"}</strong>
                <span>{live.stopping ? "Saving the recording…" : "Recording. Audio is saved as you go."}</span>
              </div>
            </div>
            <button className="lp-stop" onClick={onStop} disabled={!live.ready}>
              <span className="sq" />{live.stopping ? "Stopping…" : "Stop"}
            </button>
          </div>
          <div className="live-page-label">
            <strong>Live draft</strong>
            <p>{live.stopping ? "Refining the transcript…" : "Parello refines this into the final transcript after you stop."}</p>
          </div>
          <div className="live-page-statusline" role="status" aria-live="polite">
            {live.stopping ? "Refining the transcript…" : live.notice || lagStatus}
          </div>
          <div className="lp-body live-page-body" ref={bodyRef} onScroll={onTranscriptScroll} aria-label="Live transcript">
            {windowRange.start > 0 && (
              <button className="lp-older" type="button" onClick={showEarlier}>Show earlier transcript</button>
            )}
            {visibleBubbles.length === 0 ? (
              <span className="placeholder">Listening…</span>
            ) : visibleBubbles.map((bubble) => (
              <p key={bubble.id} className={`live-page-line${bubble.provisional ? " draft" : ""}`}>
                {liveDraftDisplay(bubble.text)}
              </p>
            ))}
            {!followingLive && <button type="button" className="lp-return" onClick={returnToLive}>Return to live</button>}
          </div>
        </>
      ) : (
        <>
          <div className="lp-title">Live recording</div>
          <div className="lp-meta">
            <span className="clock"><ClockIcon /><b>{fmtDur(elapsed) || "0:00"}</b></span>
            <div className="level-list" aria-label="Audio source levels">
              {Object.entries(live.sourceLabels).map(([source, label]) => (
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
            {live.notice || lagStatus}
          </div>
          <div className="lp-body" ref={bodyRef} onScroll={onTranscriptScroll} aria-label="Live transcript">
            {windowRange.start > 0 && (
              <button className="lp-older" type="button" onClick={showEarlier}>Show earlier transcript</button>
            )}
            {visibleBubbles.length === 0 ? (
              <span className="placeholder">Listening…</span>
            ) : visibleBubbles.map((bubble) => (
              <div key={bubble.id} className={`bub${bubble.provisional ? " draft" : ""}`}>{bubble.text}</div>
            ))}
          </div>
          <div className="lp-foot">
            {!followingLive && <button type="button" className="lp-return" onClick={returnToLive}>Return to live</button>}
            <button className="lp-stop" onClick={onStop} disabled={!live.ready}>
              <span className="sq" />{live.stopping ? "Stopping…" : "Stop"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
