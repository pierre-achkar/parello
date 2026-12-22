import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveSegment } from "../types";
import type { LiveState } from "../hooks/useLiveSession";
import { LivePanel, toBubbles } from "./LivePanel";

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
    level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, startedAt: 1, pausedAt: null, modelTag: "parakeet", notice: null,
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
    <LivePanel live={liveState(segments)} speakerish={false} onStop={vi.fn()} />,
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
    speakerish={false} onStop={vi.fn()} />);
  expect(body.scrollTop).toBe(0);

  const returnButton = screen.getByRole("button", { name: /return to live/i });
  expect(returnButton).toBeTruthy();
  fireEvent.click(returnButton);
  expect(container.querySelectorAll(".bub")).toHaveLength(100);
});

it("shows catch-up lag without hiding the live transcript", () => {
  render(<LivePanel live={{ ...liveState([segment(0, "Still saved.")]), lagSeconds: 4.25 }}
    speakerish={false} onStop={vi.fn()} />);

  expect(screen.getByRole("status").textContent).toMatch(/catching up.*4\.3 s behind/i);
  expect(screen.getByText("Still saved.")).toBeTruthy();
});

it("makes clear that speaker labels are added after live recording", () => {
  const { container } = render(
    <LivePanel live={liveState([segment(0, "Live words.")])} speakerish onStop={vi.fn()} />,
  );

  expect(container.querySelector(".lp-notice")?.textContent)
    .toMatch(/speaker labels are added after recording.*live speaker labels are not available yet/i);
});

it("renders the live draft as the Meetings page and confirms audio is saved as it goes", () => {
  const view = render(<LivePanel live={liveState([
    segment(0, "Planning starts now?!"), segment(1, "Guten Morgen, München!"),
  ])}
    speakerish onStop={vi.fn()} variant="page" />);

  expect(view.container.querySelector(".live-panel--page")).toBeTruthy();
  expect(screen.getByText("Live draft")).toBeTruthy();
  expect(screen.getByText(/recording\. audio is saved as you go/i)).toBeTruthy();
  expect(screen.getByText("planning starts now")).toBeTruthy();
  expect(screen.getByText("guten morgen münchen")).toBeTruthy();
  expect(screen.queryByText("Planning starts now?!")).toBeNull();
  expect(screen.getByRole("button", { name: /stop/i })).toBeTruthy();
});

it("offers Return to live after the user opens earlier meeting text", () => {
  const segments = Array.from({ length: 250 }, (_, index) => segment(index, `Sentence ${index}.`));
  render(<LivePanel live={liveState(segments)} speakerish={false} onStop={vi.fn()} variant="page" />);

  fireEvent.click(screen.getByRole("button", { name: /show earlier transcript/i }));

  expect(screen.getByRole("button", { name: /return to live/i })).toBeTruthy();
});

it("shows a dismissible, non-blocking reminder only when asked", () => {
  const onDismiss = vi.fn();
  const { rerender } = render(<LivePanel live={liveState([])} speakerish={false} onStop={vi.fn()} variant="page" />);
  expect(screen.queryByText("Tell participants you're recording.")).toBeNull();

  rerender(<LivePanel live={liveState([])} speakerish={false} onStop={vi.fn()} variant="page" reminder onDismissReminder={onDismiss} />);
  expect(screen.getByText("Tell participants you're recording.").closest("[role=status]")).not.toBeNull();
  expect((screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(onDismiss).toHaveBeenCalled();
});

it("shows the quiet warning with a countdown and routes Keep recording and Stop now", () => {
  const onStop = vi.fn();
  const onKeep = vi.fn();
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  render(<LivePanel live={liveState([])} speakerish={false} onStop={onStop} quiet={{ stopsAt: 1_045_000 }} onKeep={onKeep} />);
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("No one has spoken for 2 minutes. Is the meeting over? Recording stops in 0:45 unless someone speaks.");
  expect(alert.querySelector("[aria-live='off']")?.textContent).toBe("0:45");
  fireEvent.click(screen.getByRole("button", { name: "Keep recording" }));
  expect(onKeep).toHaveBeenCalledOnce();
  fireEvent.click(within(alert).getByRole("button", { name: "Stop now" }));
  expect(onStop).toHaveBeenCalledOnce();
});

it("asks whether the meeting is over when it only warns, and shows nothing otherwise", () => {
  const props = { live: liveState([]), speakerish: false, onStop: vi.fn(), onKeep: vi.fn() };
  const { rerender } = render(<LivePanel {...props} quiet={{ stopsAt: null }} />);
  expect(screen.getByRole("alert").textContent).toContain("No one has spoken for 2 minutes. Is the meeting over?");
  rerender(<LivePanel {...props} quiet={null} />);
  expect(screen.queryByRole("alert")).toBeNull();
});
