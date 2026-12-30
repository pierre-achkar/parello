import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LiveState } from "./useLiveSession";
import { COUNTDOWN_MS, LEVEL_STALE_MS, QUIET_MS, QuietClock, useQuietStop } from "./useQuietStop";

afterEach(() => { cleanup(); vi.useRealTimers(); });

/** Drives a clock in 1 s steps, feeding levels like a live session (4 updates a second would not change the result). */
function run(clock: QuietClock, from: number, to: number, levels: Record<string, number>, text = 0) {
  let last = { warning: null as ReturnType<QuietClock["tick"]>["warning"], stop: false };
  let stops = 0;
  for (let t = from; t < to; t += 1000) {
    clock.levels(levels, t);
    clock.transcript(text, t);
    last = clock.tick(t, false);
    if (last.stop) stops++;
  }
  return { ...last, stops };
}

const HALF = QUIET_MS / 2;

describe("QuietClock", () => {
  it("reaches the warning in a quiet room with steady hum", () => {
    const clock = new QuietClock(0, "stop");
    expect(run(clock, 0, QUIET_MS - 1000, { mic: 0.02, system: 0 }).warning).toBeNull();
    expect(run(clock, QUIET_MS - 1000, QUIET_MS + 1000, { mic: 0.02, system: 0 }).warning).not.toBeNull();
  });

  it("resets on sustained speech on any source", () => {
    const clock = new QuietClock(0, "stop");
    run(clock, 0, HALF, { mic: 0.02, system: 0 });
    for (let t = HALF; t <= HALF + 1500; t += 100) clock.levels({ mic: 0.02, system: 0.05 }, t);
    expect(run(clock, HALF + 1000, HALF + QUIET_MS, { mic: 0.02, system: 0 }).warning).toBeNull();
    expect(run(clock, HALF + QUIET_MS, HALF + QUIET_MS + 10_000, { mic: 0.02, system: 0 }).warning).not.toBeNull();
  });

  it("ignores a single loud frame, such as a click or bump, in a quiet room", () => {
    const clock = new QuietClock(0, "stop");
    // 1 s frames: one frame at 0.013 RMS (the loudest seen in a silent room) every 30 s, never two in a row.
    const warned = run(clock, 0, QUIET_MS + 2000, { mic: 0.0008 });
    expect(warned.warning).not.toBeNull();
    const clock2 = new QuietClock(0, "stop");
    for (let t = 0; t <= QUIET_MS + 1000; t += 1000) {
      clock2.levels({ mic: t % 30_000 === 0 ? 0.013 : 0.0008 }, t);
      clock2.tick(t, false);
    }
    expect(clock2.tick(QUIET_MS + 1000, false).warning).not.toBeNull();
  });

  it("counts two loud 1 s frames in a row as speech, but not loud, quiet, loud", () => {
    const speech = new QuietClock(0, "stop");
    run(speech, 0, HALF, { mic: 0.001 });
    run(speech, HALF, HALF + 2000, { mic: 0.02 });
    expect(run(speech, HALF + 2000, HALF + QUIET_MS, { mic: 0.001 }).warning).toBeNull();

    const blips = new QuietClock(0, "stop");
    run(blips, 0, HALF, { mic: 0.001 });
    for (const [t, level] of [[HALF, 0.02], [HALF + 1000, 0.001], [HALF + 2000, 0.02]]) blips.levels({ mic: level }, t);
    expect(run(blips, HALF + 3000, QUIET_MS + 1000, { mic: 0.001 }).warning).not.toBeNull();
  });

  it("resets when the transcript grows", () => {
    const clock = new QuietClock(0, "stop");
    run(clock, 0, HALF, { mic: 0 });
    run(clock, HALF, HALF + 1000, { mic: 0 }, 12);
    expect(run(clock, HALF + 1000, HALF + QUIET_MS, { mic: 0 }, 12).warning).toBeNull();
  });

  it("holds the clock while level updates stop, then resumes", () => {
    const clock = new QuietClock(0, "stop");
    run(clock, 0, HALF, { mic: 0 });
    for (let t = HALF; t < 2_000_000; t += 1000) expect(clock.tick(t, false).warning).toBeNull();
    // Capture back after the gap: a full quiet period is needed again.
    expect(run(clock, 2_000_000, 2_000_000 + QUIET_MS - 5000, { mic: 0 }).warning).toBeNull();
    expect(run(clock, 2_000_000 + QUIET_MS - 5000, 2_000_000 + QUIET_MS + LEVEL_STALE_MS + 1000, { mic: 0 }).warning).not.toBeNull();
  });

  it("holds the clock for a notice or transcription lag", () => {
    const clock = new QuietClock(0, "stop");
    for (let t = 0; t < 2 * QUIET_MS; t += 1000) {
      clock.levels({ mic: 0 }, t);
      expect(clock.tick(t, true).warning).toBeNull();
    }
  });

  it("stops once, and only after the countdown, in stop mode", () => {
    const clock = new QuietClock(0, "stop");
    const warned = run(clock, 0, QUIET_MS + 1000, { mic: 0 });
    expect(warned.warning?.stopsAt).toBe(QUIET_MS + COUNTDOWN_MS);
    expect(warned.stops).toBe(0);
    expect(run(clock, QUIET_MS + 1000, QUIET_MS + COUNTDOWN_MS + 10_000, { mic: 0 }).stops).toBe(1);
  });

  it("never stops in ask mode", () => {
    const clock = new QuietClock(0, "ask");
    const result = run(clock, 0, 3 * QUIET_MS, { mic: 0 });
    expect(result.stops).toBe(0);
    expect(result.warning).toEqual({ stopsAt: null });
  });

  it("keep() resets the clock and the warning can return", () => {
    const clock = new QuietClock(0, "stop");
    run(clock, 0, QUIET_MS + 10_000, { mic: 0 });
    clock.keep(QUIET_MS + 10_000);
    expect(run(clock, QUIET_MS + 10_000, 2 * QUIET_MS, { mic: 0 }).warning).toBeNull();
    expect(run(clock, 2 * QUIET_MS, 2 * QUIET_MS + 20_000, { mic: 0 }).warning).not.toBeNull();
  });

  it("cancels the countdown when speech resumes", () => {
    const clock = new QuietClock(0, "stop");
    run(clock, 0, QUIET_MS + 20_000, { mic: 0 });
    for (let t = QUIET_MS + 20_000; t <= QUIET_MS + 21_500; t += 100) clock.levels({ mic: 0.2 }, t);
    const after = run(clock, QUIET_MS + 21_000, QUIET_MS + 21_500 + QUIET_MS - 1000, { mic: 0 });
    expect(after.warning).toBeNull();
    expect(after.stops).toBe(0);
  });
});

it("never warns or stops during a pause, and starts a new quiet period after it", () => {
  vi.useFakeTimers();
  const onStop = vi.fn();
  const recording = { active: true, ready: true, stopping: false, notice: null, lagSeconds: 0, segments: [], pausedAt: null } as unknown as LiveState;
  let quiet = { microphone: 0 };
  const view = renderHook((live: LiveState) => useQuietStop(live, "stop", onStop), { initialProps: { ...recording, pausedAt: 1, frameLevels: quiet } as LiveState });
  const pass = (seconds: number, pausedAt: number | null) => {
    for (let i = 0; i < seconds; i++) {
      quiet = { microphone: 0 };
      view.rerender({ ...recording, pausedAt, frameLevels: quiet });
      act(() => { vi.advanceTimersByTime(1000); });
      if (pausedAt) expect(view.result.current.warning).toBeNull();
    }
  };
  pass(600, 1);
  expect(onStop).not.toHaveBeenCalled();
  pass(QUIET_MS / 1000 - 5, null);
  expect(view.result.current.warning).toBeNull();
  pass(10, null);
  expect(view.result.current.warning).not.toBeNull();
});

it("neither warns nor stops while quiet voices, too low for the levels, make the live text grow", () => {
  vi.useFakeTimers();
  const onStop = vi.fn();
  const segments: LiveState["segments"] = [];   // one buffer that grows, as in useLiveSession
  const recording = { active: true, ready: true, stopping: false, notice: null, lagSeconds: 0, segments, pausedAt: null } as unknown as LiveState;
  const view = renderHook((live: LiveState) => useQuietStop(live, "stop", onStop), { initialProps: { ...recording, segmentRevision: 0, frameLevels: { microphone: 0.004 } } });
  const pass = (seconds: number, talking: boolean) => {
    for (let i = 0; i < seconds; i++) {
      if (talking && i % 60 === 0) segments.push({ id: `live-${segments.length}`, start: i, end: i + 1, text: " Quietly.", state: "committed" });
      view.rerender({ ...recording, segmentRevision: segments.length, frameLevels: { microphone: 0.004 } });
      act(() => { vi.advanceTimersByTime(1000); });
      if (talking) expect(view.result.current.warning).toBeNull();
    }
  };
  pass(600, true);
  expect(onStop).not.toHaveBeenCalled();
  pass(QUIET_MS / 1000, false);
  expect(view.result.current.warning).not.toBeNull();
});

it.each([
  ["the microphone was lost", { sourceStopped: { title: "Microphone stopped", text: "" } }],
  ["macOS did not allow system audio", { microphoneOnly: true }],
])("never warns or stops when %s: the silence can be the missing side", (_, missing) => {
  vi.useFakeTimers();
  const onStop = vi.fn();
  const recording = { active: true, ready: true, stopping: false, notice: null, lagSeconds: 0, segments: [], pausedAt: null, ...missing } as unknown as LiveState;
  const view = renderHook((live: LiveState) => useQuietStop(live, "stop", onStop), { initialProps: { ...recording, frameLevels: { system: 0 } } });
  for (let i = 0; i < 600; i++) {
    view.rerender({ ...recording, frameLevels: { system: 0 } });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(view.result.current.warning).toBeNull();
  }
  expect(onStop).not.toHaveBeenCalled();
});
