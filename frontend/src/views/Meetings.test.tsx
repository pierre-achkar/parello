import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveState } from "../hooks/useLiveSession";
import { Meetings } from "./Meetings";

const actions = { onStop: vi.fn(), onPause: vi.fn(), onResume: vi.fn() };

afterEach(() => cleanup());

it("keeps the page and its history while the live card records", () => {
  const live: LiveState = {
    active: true, ready: true, stopping: false, transcriptionReady: true, saved: true,
    finalized: "", draft: "", segments: [{ id: "live-1", start: 0, end: 1,
      text: "Saved words.", state: "committed" }], segmentRevision: 1, lagSeconds: 0,
    level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, pausedAt: null, startedAt: Date.now() - 5000,
    notice: null,
  };
  const view = render(<Meetings
    jobs={[]} jobsLoading={false} jobsError={null} capabilities={null} settings={null}
    recording onRecord={vi.fn()} live={live} {...actions}
    onOpenJob={vi.fn()} onRefreshJobs={async () => []} onRetryJobs={vi.fn()} onOpenSettings={vi.fn()} onFinishSetup={vi.fn()} onOpenSystemSettings={vi.fn()}
  />);

  expect(view.container.querySelector(".rec-live")).toBeTruthy();
  expect(screen.getByText("Saved words.")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Transcribe" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "History" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start recording" })).toBeNull();
});

const idle: LiveState = { active: false, sourceLabels: {} } as LiveState;

it("starts with the two cards, then an empty history", () => {
  render(<Meetings
    jobs={[]} jobsLoading={false} jobsError={null} capabilities={null} settings={null}
    recording={false} onRecord={vi.fn()} live={idle} {...actions}
    onOpenJob={vi.fn()} onRefreshJobs={async () => []} onRetryJobs={vi.fn()} onOpenSettings={vi.fn()} onFinishSetup={vi.fn()} onOpenSystemSettings={vi.fn()} />);
  expect(screen.getAllByRole("heading").map((h) => h.textContent))
    .toEqual(["Transcribe", "Live recording", "Import audio", "History"]);
  expect(screen.getByText("No recordings yet. Start one above or drop in a file.")).toBeTruthy();
});
