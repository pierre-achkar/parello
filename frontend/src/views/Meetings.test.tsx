import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveState } from "../hooks/useLiveSession";
import { Meetings } from "./Meetings";

afterEach(() => cleanup());

it("replaces the meeting list with the live reader while a recording is active", () => {
  const live: LiveState = {
    active: true, ready: true, stopping: false, transcriptionReady: true, saved: true,
    finalized: "", draft: "", segments: [{ id: "live-1", start: 0, end: 1,
      text: "Saved words.", state: "committed" }], segmentRevision: 1, lagSeconds: 0,
    level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, pausedAt: null, startedAt: Date.now() - 5000,
    modelTag: "model", notice: null,
  };
  const view = render(<Meetings
    jobs={[]} jobsLoading={false} jobsError={null} capabilities={null} settings={null}
    recording onRecord={vi.fn()} live={live} onStop={vi.fn()}
    onOpenJob={vi.fn()} onRefreshJobs={async () => []} onRetryJobs={vi.fn()} onOpenSettings={vi.fn()}
  />);

  expect(view.container.querySelector(".live-panel--page")).toBeTruthy();
  expect(screen.getByText("saved words")).toBeTruthy();
  expect(view.container.querySelector(".meeting-actions")).toBeNull();
});

const job = (id: string, status: "done" | "running" | "error", created: number) => ({
  id, filename: `${id}.wav`, title: id, mode: "transcribe", language: "en", detected_language: null,
  transcript_language: null, num_speakers: null, status, stage: status, stage_label: status,
  indeterminate: false, error: null, duration: 10, speakers: [], created_at: created, elapsed: 1, eta: null,
  progress: 0.4, outputs: [], cancellable: status === "running", retryable: false, retry_of: null,
  brief_generating: false, origin: "upload", asr_backend: null, asr_model: null, diarization_model: null,
  live_backend: null, live_model: null,
}) as never;

const idle: LiveState = { active: false } as LiveState;
const page = (jobs: unknown[]) => render(<Meetings
  jobs={jobs as never} jobsLoading={false} jobsError={null} capabilities={null} settings={null}
  recording={false} onRecord={vi.fn()} live={idle} onStop={vi.fn()}
  onOpenJob={vi.fn()} onRefreshJobs={async () => []} onRetryJobs={vi.fn()} onOpenSettings={vi.fn()} />);
const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

it("orders the sections and shows In progress only while a job runs", () => {
  const view = page([job("a", "done", 5), job("b", "done", 4)]);
  expect(headings()).toEqual(["New transcript", "History"]);
  view.unmount();
  page([job("a", "done", 5), job("run", "running", 9)]);
  expect(headings()).toEqual(["In progress", "New transcript", "History"]);
  expect(screen.getByText("1 running")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel transcription" })).toBeTruthy();
});

it("shows the 3 newest recordings, then all of them in place, then fewer", async () => {
  const user = userEvent.setup();
  page([1, 2, 3, 4, 5].map((n) => job(`rec${n}`, n === 3 ? "error" : "done", n)));
  const names = () => Array.from(document.querySelectorAll(".trow .name")).map((el) => el.textContent);
  expect(names()).toEqual(["rec5", "rec4", "rec3"]);
  expect(screen.queryByRole("searchbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show All Recordings (5)" }));
  expect(names()).toHaveLength(5);
  expect(screen.getByRole("searchbox", { name: "Search recordings" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Clear Finished" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Show Fewer" }));
  expect(names()).toHaveLength(3);
});
