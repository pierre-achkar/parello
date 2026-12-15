import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Job } from "../types";
import { History } from "./History";

vi.mock("../api", () => ({
  api: {
    deleteJob: vi.fn(),
    renameRecording: vi.fn(),
  },
}));

function liveJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "live-recording",
    filename: "2026-11-17T09-30-00.wav",
    title: null,
    mode: "transcribe",
    language: "en",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "done",
    stage: "done",
    stage_label: "Finished",
    indeterminate: false,
    error: null,
    duration: 10,
    speakers: [],
    created_at: 1,
    elapsed: 1,
    eta: null,
    progress: 1,
    outputs: [],
    cancellable: false,
    retryable: false,
    retry_of: null,
    brief_generating: false,
    origin: "live",
    asr_backend: null,
    asr_model: null,
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "live-model",
    ...overrides,
  } as Job;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("renames a live recording from History", async () => {
  const user = userEvent.setup();
  const refresh = deferred<Job[]>();
  const onRefresh = vi.fn(() => refresh.promise);
  vi.mocked(api.renameRecording).mockResolvedValue({ ok: true, title: "Planning sync" });
  const props = { onOpen: vi.fn(), onRefresh };
  const { rerender } = render(<History jobs={[liveJob()]} {...props} />);

  await user.click(screen.getByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" }));
  const input = screen.getByRole("textbox", { name: "Recording title" });
  await user.clear(input);
  await user.type(input, "Planning sync");
  await user.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(api.renameRecording).toHaveBeenCalledWith(
    "live-recording", "Planning sync",
  ));
  await waitFor(() => expect(screen.getAllByText("Planning sync").length).toBeGreaterThan(0));
  refresh.resolve([liveJob({ title: "Planning sync" })]);
  rerender(<History jobs={[liveJob({ title: "Planning sync" })]} {...props} />);
  await waitFor(() => expect(screen.getAllByText("Planning sync").length).toBeGreaterThan(0));
  expect(onRefresh).toHaveBeenCalledOnce();
});

it("keeps the editor open and reports an API error", async () => {
  const user = userEvent.setup();
  vi.mocked(api.renameRecording).mockRejectedValue(new Error("Could not save title"));
  render(<History jobs={[liveJob({ title: "Original title" })]} onOpen={vi.fn()}
                  onRefresh={vi.fn(async () => [])} />);

  await user.click(screen.getByRole("button", { name: "Rename Original title" }));
  await user.clear(screen.getByRole("textbox", { name: "Recording title" }));
  await user.type(screen.getByRole("textbox", { name: "Recording title" }), "New title");
  await user.click(screen.getByRole("button", { name: "Save" }));

  expect((await screen.findByRole("alert")).textContent).toContain("Could not save title");
  expect(screen.getByRole("textbox", { name: "Recording title" })).toBeTruthy();
});

it("keeps loaded meetings visible when a background refresh fails", async () => {
  const onRetryJobs = vi.fn();
  render(<History jobs={[liveJob({ title: "Planning sync" })]} error="Could not refresh meetings."
    onRetryJobs={onRetryJobs} onOpen={vi.fn()} onRefresh={vi.fn(async () => [])} />);

  expect(screen.getByRole("alert").textContent).toContain("Could not refresh meetings.");
  expect(screen.getAllByRole("button", { name: /Planning sync/ })
    .some((button) => button.classList.contains("trow-open"))).toBe(true);
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  expect(onRetryJobs).toHaveBeenCalledOnce();
});

it("reconciles an earlier rename when a later sibling title wins", async () => {
  const user = userEvent.setup();
  let finishFirstRefresh!: (jobs: Job[]) => void;
  let finishSecondRefresh!: (jobs: Job[]) => void;
  const firstRefresh = new Promise<Job[]>((resolve) => { finishFirstRefresh = resolve; });
  const secondRefresh = new Promise<Job[]>((resolve) => { finishSecondRefresh = resolve; });
  const firstVersion = liveJob({ id: "version-a" });
  const secondVersion = liveJob({ id: "version-b" });
  const authoritative = [
    { ...firstVersion, title: "Second title" },
    { ...secondVersion, title: "Second title" },
  ];
  const onRefresh = vi.fn().mockReturnValueOnce(firstRefresh).mockReturnValueOnce(secondRefresh);
  vi.mocked(api.renameRecording)
    .mockResolvedValueOnce({ ok: true, title: "First title" })
    .mockResolvedValueOnce({ ok: true, title: "Second title" });
  const props = { onOpen: vi.fn(), onRefresh };
  const { rerender } = render(<History jobs={[firstVersion, secondVersion]} {...props} />);

  const renameButtons = screen.getAllByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" });
  await user.click(renameButtons[0]);
  await user.clear(screen.getByRole("textbox", { name: "Recording title" }));
  await user.type(screen.getByRole("textbox", { name: "Recording title" }), "First title");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getAllByText("First title").length).toBeGreaterThan(0));

  await user.click(screen.getByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" }));
  const secondEditor = screen.getAllByRole("textbox", { name: "Recording title" })[1];
  await user.clear(secondEditor);
  await user.type(secondEditor, "Second title");
  await user.click(within(secondEditor.closest("form")!).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.renameRecording).toHaveBeenCalledTimes(2));
  expect((screen.getAllByRole("textbox", { name: "Recording title" })[1] as HTMLInputElement).value)
    .toBe("Second title");

  finishFirstRefresh(authoritative);
  finishSecondRefresh(authoritative);
  rerender(<History jobs={authoritative} {...props} />);
  await waitFor(() => expect(screen.getAllByText("Second title").length).toBeGreaterThanOrEqual(2));
  expect(screen.queryByText("First title")).toBeNull();
});

it("drops an optimistic title after a failed refresh so polling can correct it", async () => {
  const user = userEvent.setup();
  let failFirstRefresh!: (jobs: Job[]) => void;
  let finishSecondRefresh!: (jobs: Job[]) => void;
  const firstRefresh = new Promise<Job[]>((resolve) => { failFirstRefresh = resolve; });
  const secondRefresh = new Promise<Job[]>((resolve) => { finishSecondRefresh = resolve; });
  const firstVersion = liveJob({ id: "version-a" });
  const secondVersion = liveJob({ id: "version-b" });
  const initialJobs = [firstVersion, secondVersion];
  const authoritative = [
    { ...firstVersion, title: "Second title" },
    { ...secondVersion, title: "Second title" },
  ];
  const onRefresh = vi.fn().mockReturnValueOnce(firstRefresh).mockReturnValueOnce(secondRefresh);
  vi.mocked(api.renameRecording)
    .mockResolvedValueOnce({ ok: true, title: "First title" })
    .mockResolvedValueOnce({ ok: true, title: "Second title" });
  const props = { onOpen: vi.fn(), onRefresh };
  const { rerender } = render(<History jobs={initialJobs} {...props} />);

  await user.click(screen.getAllByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" })[0]);
  await user.clear(screen.getByRole("textbox", { name: "Recording title" }));
  await user.type(screen.getByRole("textbox", { name: "Recording title" }), "First title");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getAllByText("First title").length).toBeGreaterThan(0));

  await user.click(screen.getByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" }));
  const secondEditor = screen.getAllByRole("textbox", { name: "Recording title" })[1];
  await user.clear(secondEditor);
  await user.type(secondEditor, "Second title");
  await user.click(within(secondEditor.closest("form")!).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.renameRecording).toHaveBeenCalledTimes(2));
  expect((screen.getAllByRole("textbox", { name: "Recording title" })[1] as HTMLInputElement).value)
    .toBe("Second title");

  failFirstRefresh([]);
  await waitFor(() => expect(screen.queryByText("First title")).toBeNull());
  finishSecondRefresh(authoritative);
  rerender(<History jobs={authoritative} {...props} />);
  await waitFor(() => expect(screen.getAllByText("Second title").length).toBeGreaterThanOrEqual(2));
});

it("offers Rename for an imported recording too", async () => {
  render(<History jobs={[liveJob({ origin: "upload", filename: "call.m4a" })]}
                  onOpen={vi.fn()} onRefresh={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Rename call.m4a" })).toBeTruthy();
});
