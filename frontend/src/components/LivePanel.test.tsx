import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { nativeBridge } from "../dictation/nativeBridge";
import type { LiveSegment } from "../types";
import type { LiveState } from "../hooks/useLiveSession";
import { LivePanel, toBubbles } from "./LivePanel";

const actions = { onStop: vi.fn(), onPause: vi.fn(), onResume: vi.fn() };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function segment(index: number, text: string, state: LiveSegment["state"] = "committed"): LiveSegment {
  return { id: `live-${index}`, start: index, end: index + 1, text, state };
}

function liveState(segments: LiveSegment[]): LiveState {
  return {
    active: true, ready: true, stopping: false, transcriptionReady: true, saved: true,
    finalized: "", draft: "", segments, segmentRevision: 0, lagSeconds: 0,
    level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, startedAt: 1, pausedAt: null, notice: null,
  };
}

it("keeps sentence IDs stable as the provisional tail becomes committed", () => {
  const before = toBubbles([
    segment(0, "Hello "), segment(1, "world.", "provisional"),
  ]);
  const after = toBubbles([
    segment(0, "Hello "), segment(1, "world."), segment(2, " Next.", "provisional"),
  ]);

  expect(before[0].id).toBe("live-0");
  expect(after[0]).toEqual({ id: "live-0", text: "Hello world.", provisional: false });
  expect(after[1].id).toBe("live-2");
});

it("bounds rendered transcript history and lets the user return to the live edge", () => {
  const segments = Array.from({ length: 250 }, (_, index) => segment(index, `Sentence ${index}. `));
  const { container, rerender } = render(
    <LivePanel live={liveState(segments)} speakerish={false} {...actions} />,
  );
  const body = container.querySelector(".lp-body") as HTMLDivElement;
  Object.defineProperty(body, "scrollHeight", { configurable: true, value: 12_000 });
  Object.defineProperty(body, "clientHeight", { configurable: true, value: 400 });

  expect(container.querySelectorAll(".bub")).toHaveLength(100);
  fireEvent.click(screen.getByRole("button", { name: /show earlier transcript/i }));
  expect(container.querySelectorAll(".bub")).toHaveLength(200);

  body.scrollTop = 0;
  fireEvent.scroll(body);
  rerender(<LivePanel live={liveState([...segments, segment(250, "Newest sentence.")])}
    speakerish={false} {...actions} />);
  expect(body.scrollTop).toBe(0);

  const returnButton = screen.getByRole("button", { name: /return to live/i });
  expect(returnButton).toBeTruthy();
  fireEvent.click(returnButton);
  expect(container.querySelectorAll(".bub")).toHaveLength(100);
});

it("shows catch-up lag without hiding the live transcript", () => {
  render(<LivePanel live={{ ...liveState([segment(0, "Still saved.")]), lagSeconds: 4.25 }}
    speakerish={false} {...actions} />);

  expect(screen.getByText(/catching up.*4\.3 s behind/i)).toBeTruthy();
  expect(screen.getByText("Still saved.")).toBeTruthy();
});

it("does not call it catching up when the text waits a moment for the other side", () => {
  render(<LivePanel live={{ ...liveState([]), lagSeconds: 2.4 }} speakerish={false} {...actions} variant="page" />);
  expect(screen.queryByText(/catching up/i)).toBeNull();
});

it.each(["page", "floating"] as const)("says that live text is getting ready (%s)", (variant) => {
  render(<LivePanel live={{ ...liveState([]), transcriptionReady: false }} speakerish={false} variant={variant} {...actions} />);
  expect(screen.getByText("Live text is getting ready…")).toBeTruthy();
});

it("makes clear that speaker labels are added after live recording", () => {
  const { container } = render(
    <LivePanel live={liveState([segment(0, "Live words.")])} speakerish {...actions} />,
  );

  expect(container.querySelector(".lp-notice")?.textContent)
    .toBe("When you stop, Parello writes the final transcript and adds speaker labels.");
});

const sentences = (count: number) => Array.from({ length: count }, (_, index) => segment(index, `Sentence ${index}.`));
const shown = (container: HTMLElement) => [...container.querySelectorAll(".rec-live__text p")].map((p) => p.textContent);

it("shows the running text on the card, with the words still being heard marked", () => {
  const live = liveState([...sentences(4), segment(4, "Sentence 4", "provisional")]);
  const { container } = render(<LivePanel live={{ ...live, sourceLabels: { microphone: "Microphone", system: "System audio" } }} {...actions} variant="page" />);
  expect(shown(container)).toEqual(["Sentence 0.", "Sentence 1.", "Sentence 2.", "Sentence 3.", "Sentence 4"]);
  expect([...container.querySelectorAll("p.is-draft")].map((p) => p.textContent)).toEqual(["Sentence 4"]);
  expect(container.querySelector(".rec-live__state")?.textContent).toBe("Recording");
  expect(screen.getByText("Microphone + System audio")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Return to live" })).toBeNull();
});

it("stays where the user scrolled on the card until Return to live", () => {
  const { container, rerender } = render(<LivePanel live={liveState(sentences(250))} {...actions} variant="page" />);
  const box = screen.getByRole("log", { name: "Live transcript" });
  Object.defineProperty(box, "scrollHeight", { configurable: true, value: 12_000 });
  Object.defineProperty(box, "clientHeight", { configurable: true, value: 400 });
  expect(shown(container)).toHaveLength(100);
  box.scrollTop = 50;
  fireEvent.scroll(box);
  rerender(<LivePanel live={liveState(sentences(251))} {...actions} variant="page" />);
  expect(box.scrollTop).toBe(50);
  fireEvent.click(screen.getByRole("button", { name: "Return to live" }));
  expect(box.scrollTop).toBe(12_000);
  expect(shown(container).at(-1)).toBe("Sentence 250.");
  expect(document.activeElement).toBe(box);
  expect(screen.queryByRole("button", { name: "Return to live" })).toBeNull();
});

it.each(["page", "floating"] as const)("turns Pause into Resume and can still stop while paused (%s)", (variant) => {
  const calls = { onStop: vi.fn(), onPause: vi.fn(), onResume: vi.fn() };
  const live = { ...liveState([]), startedAt: 1_000, pausedAt: 66_000 };
  const { container, rerender } = render(<LivePanel live={{ ...live, pausedAt: null }} speakerish={false} {...calls} variant={variant} />);
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  expect(calls.onPause).toHaveBeenCalledOnce();

  rerender(<LivePanel live={live} speakerish={false} {...calls} variant={variant} />);
  expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  expect(container.textContent).toContain("Paused");
  expect(container.textContent).toContain("1:05");
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(calls.onResume).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
  expect(calls.onStop).toHaveBeenCalledOnce();
});

it("cannot pause or stop before capture is ready or while stopping", () => {
  const disabled = (name: string) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
  const { container, rerender } = render(<LivePanel live={{ ...liveState([]), ready: false }} speakerish={false} {...actions} variant="page" />);
  expect([disabled("Pause"), disabled("Stop and transcribe")]).toEqual([true, true]);
  rerender(<LivePanel live={{ ...liveState([]), ready: false, stopping: true }} speakerish={false} {...actions} variant="page" />);
  expect([disabled("Pause"), disabled("Stopping…")]).toEqual([true, true]);
  expect(container.querySelector(".rec-live__state")?.textContent).toBe("Saving the recording…");
});

it("drives the meter with the louder source", () => {
  const tallest = (levels: Record<string, number>) => {
    const { container } = render(<LivePanel live={{ ...liveState([]), levels }} speakerish={false} {...actions} variant="page" />);
    const bars = [...container.querySelectorAll<HTMLElement>(".rec-live__meter i")];
    expect(bars).toHaveLength(28);
    const max = Math.max(...bars.map((bar) => Number(bar.style.transform.match(/scaleY\((.+)\)/)![1])));
    cleanup();
    return max;
  };
  const quiet = tallest({});
  const loud = tallest({ microphone: 0.01, system: 0.2 });
  expect(loud).toBeGreaterThan(quiet);
  expect(tallest({ microphone: 0.2, system: 0.01 })).toBe(loud);
});

it("says on the card when the text is behind or the connection is lost", () => {
  const { rerender } = render(<LivePanel live={{ ...liveState([]), lagSeconds: 4.25 }} speakerish={false} {...actions} variant="page" />);
  expect(screen.getByText("Catching up · 4.3 s behind").getAttribute("role")).toBe("status");
  rerender(<LivePanel live={{ ...liveState([]), notice: "Reconnecting. Your recording continues…" }}
    speakerish={false} {...actions} variant="page" />);
  expect(screen.getByText("Reconnecting. Your recording continues…")).toBeTruthy();
});

it("shows a dismissible, non-blocking reminder only when asked", () => {
  const onDismiss = vi.fn();
  const { rerender } = render(<LivePanel live={liveState([])} speakerish={false} {...actions} variant="page" />);
  expect(screen.queryByText("Tell participants you’re recording.")).toBeNull();

  rerender(<LivePanel live={liveState([])} speakerish={false} {...actions} variant="page" reminder onDismissReminder={onDismiss} />);
  expect(screen.getByText("Tell participants you’re recording.").closest("[role=status]")).not.toBeNull();
  expect((screen.getByRole("button", { name: "Stop and transcribe" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(onDismiss).toHaveBeenCalled();
});

it("shows the quiet warning with a countdown and routes Keep recording and Stop now", () => {
  const onStop = vi.fn();
  const onKeep = vi.fn();
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  render(<LivePanel live={liveState([])} speakerish={false} {...actions} onStop={onStop} quiet={{ stopsAt: 1_045_000 }} onKeep={onKeep} />);
  const warning = document.querySelector(".toast") as HTMLElement;
  expect(warning.closest("[role=status]")).toBeTruthy();
  expect(warning.textContent).toContain("No speech for 2 minutes. Recording stops in 0:45.");
  expect(warning.querySelector("[aria-live='off']")?.textContent).toBe("0:45");
  fireEvent.click(screen.getByRole("button", { name: "Keep recording" }));
  expect(onKeep).toHaveBeenCalledOnce();
  fireEvent.click(within(warning).getByRole("button", { name: "Stop now" }));
  expect(onStop).toHaveBeenCalledOnce();
});

it("asks whether the meeting is over when it only warns, and shows nothing otherwise", () => {
  const props = { live: liveState([]), speakerish: false, ...actions, onKeep: vi.fn() };
  const { rerender } = render(<LivePanel {...props} quiet={{ stopsAt: null }} />);
  expect(document.querySelector(".toast")?.textContent).toContain("No speech for 2 minutes. Is the meeting over?");
  rerender(<LivePanel {...props} quiet={null} />);
  expect(document.querySelector(".toast")).toBeNull();
});

it.each(["page", "floating"] as const)("says that only the microphone is recorded (%s)", (variant) => {
  const open = vi.spyOn(nativeBridge, "openSettings").mockRejectedValue(new Error("no"));
  const title = "Only your microphone is recorded";
  const { rerender } = render(<LivePanel live={liveState([])} variant={variant} {...actions} />);
  expect(screen.queryByText(title)).toBeNull();
  rerender(<LivePanel live={{ ...liveState([]), microphoneOnly: true }} variant={variant} {...actions} />);
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText("macOS hasn’t allowed Parello to record system audio.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
  expect(open).toHaveBeenCalledWith("system_audio");
});

it.each(["page", "floating"] as const)("keeps saying that a source stopped (%s)", (variant) => {
  const sourceStopped = { title: "Microphone stopped", text: "Your voice is no longer recorded. To record it again, stop and start a new recording." };
  const { rerender } = render(<LivePanel live={liveState([])} variant={variant} {...actions} />);
  expect(screen.queryByText(sourceStopped.title)).toBeNull();
  rerender(<LivePanel live={{ ...liveState([]), sourceStopped }} variant={variant} {...actions} />);
  expect(screen.getByText(sourceStopped.title)).toBeTruthy();
  expect(screen.getByText(sourceStopped.text)).toBeTruthy();
});

it.each(["page", "floating"] as const)("names only the microphone when system audio never started (%s)", (variant) => {
  const sourceLabels = { microphone: "Microphone", system: "System audio (stopped)" };
  const { rerender } = render(<LivePanel live={{ ...liveState([]), sourceLabels }} variant={variant} {...actions} />);
  expect(screen.getByText(/System audio \(stopped\)/)).toBeTruthy();
  rerender(<LivePanel live={{ ...liveState([]), sourceLabels, microphoneOnly: true }} variant={variant} {...actions} />);
  expect(screen.queryByText(/System audio \(stopped\)/)).toBeNull();
});
