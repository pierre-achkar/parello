/** Warn, and optionally stop, when a live recording has had no speech on any source for 2 minutes.
 *
 *  Observes the `LiveState` of `useLiveSession`; stopping goes through the same `stop` as the Stop button.
 *  A pause, capture loss, notices and transcription lag are interruptions, not silence, so they hold the clock.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { LiveState } from "./useLiveSession";

export const QUIET_MS = 120_000;
export const COUNTDOWN_MS = 180_000;
/** No level update from any source for this long means capture is lost. */
export const LEVEL_STALE_MS = 3_000;
export const LAG_PAUSE_SECONDS = 5;
/** Sound counts as speech only when frame RMS stays above this for SPEECH_MS, allowing gaps under SPEECH_GAP_MS:
 *  with 1 s frames, two loud frames in a row. Tuned in Mac QA on two silent-room recordings (clicks and bumps,
 *  1 s RMS up to 0.013) against room speech and quiet speech played through speakers: silence never counts, speech does. */
const MIN_SPEECH_LEVEL = 0.006;
const SPEECH_MS = 1_000;
const SPEECH_GAP_MS = 1_500;

export type QuietMode = "stop" | "ask" | "off";
/** `stopsAt` is an epoch ms deadline in "stop" mode, null in "ask" mode. */
export interface QuietWarning { stopsAt: number | null }

/** The pure decision logic: feed it levels, transcript length and ticks with an explicit `now`. */
export class QuietClock {
  private lastActivity: number;
  private lastLevelAt: number;
  private textLength = 0;
  private floors: Record<string, number> = {};
  private loud: Record<string, { since: number; last: number }> = {};
  private warnedAt: number | null = null;
  private stopped = false;

  constructor(now: number, private mode: Exclude<QuietMode, "off">) {
    this.lastActivity = this.lastLevelAt = now;
  }

  levels(levels: Record<string, number>, now: number) {
    this.lastLevelAt = now;
    for (const [source, level] of Object.entries(levels)) {
      const floor = this.floors[source] ?? level;
      if (level > Math.max(MIN_SPEECH_LEVEL, floor * 4)) {
        const run = this.loud[source];
        if (!run || now - run.last > SPEECH_GAP_MS) this.loud[source] = { since: now, last: now };
        else run.last = now;
        if (now - this.loud[source].since >= SPEECH_MS) this.lastActivity = now;
      }
      // Drops at once, rises very slowly: a steady hum becomes the floor, a voice does not.
      this.floors[source] = level < floor ? level : floor + (level - floor) * 0.002;
    }
  }

  transcript(length: number, now: number) {
    if (length > this.textLength) this.lastActivity = now;
    this.textLength = length;
  }

  keep(now: number) {
    this.lastActivity = now;
    this.warnedAt = null;
  }

  /** Call about once a second. `stop` is true exactly once, when the countdown ends in "stop" mode. */
  tick(now: number, interrupted: boolean): { warning: QuietWarning | null; stop: boolean } {
    if (interrupted || now - this.lastLevelAt > LEVEL_STALE_MS) this.lastActivity = now;
    if (now - this.lastActivity < QUIET_MS) {
      this.warnedAt = null;
      return { warning: null, stop: false };
    }
    this.warnedAt ??= this.lastActivity + QUIET_MS;
    if (this.mode === "ask") return { warning: { stopsAt: null }, stop: false };
    const stopsAt = this.warnedAt + COUNTDOWN_MS;
    const stop = now >= stopsAt && !this.stopped;
    if (stop) this.stopped = true;
    return { warning: { stopsAt }, stop };
  }
}

export function useQuietStop(live: LiveState, mode: QuietMode, onStop: () => void) {
  const enabled = live.active && live.ready && !live.stopping && mode !== "off";
  const clock = useRef<QuietClock | null>(null);
  const latest = useRef({ live, onStop });
  latest.current = { live, onStop };
  const [warning, setWarning] = useState<QuietWarning | null>(null);

  useEffect(() => {
    if (!enabled) { clock.current = null; setWarning(null); return; }
    const c = clock.current = new QuietClock(Date.now(), mode);
    const id = window.setInterval(() => {
      const { live: l, onStop: stop } = latest.current;
      // With one side missing, silence does not mean that the meeting is over.
      const sideMissing = l.sourceStopped !== undefined || l.microphoneOnly === true;
      const interrupted = l.pausedAt !== null || l.notice !== null || sideMissing || (l.lagSeconds ?? 0) > LAG_PAUSE_SECONDS;
      const result = c.tick(Date.now(), interrupted);
      // Keep the same object while nothing changed, so the 1 s tick does not re-render.
      setWarning((prev) => (prev?.stopsAt ?? -1) === (result.warning?.stopsAt ?? -1) && !prev === !result.warning
        ? prev : result.warning);
      if (result.stop) stop();
    }, 1000);
    return () => window.clearInterval(id);
  }, [enabled, mode]);

  useEffect(() => { clock.current?.levels(live.frameLevels, Date.now()); }, [live.frameLevels]);
  useEffect(() => {
    clock.current?.transcript(live.segments.reduce((sum, { text }) => sum + text.length, 0), Date.now());
  }, [live.segmentRevision]); // `segments` is one buffer that changes in place

  const keep = useCallback(() => { clock.current?.keep(Date.now()); setWarning(null); }, []);
  return { warning, keep };
}
