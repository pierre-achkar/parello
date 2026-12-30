import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Job } from "../types";
import { Toasts } from "../components/ui/Toast";
import { History } from "./History";

vi.mock("../api", () => ({
  api: {
    cancelJob: vi.fn(),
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
  const input = screen.getByRole("textbox", { name: "Recording name" });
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
  await user.clear(screen.getByRole("textbox", { name: "Recording name" }));
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), "New title");
  await user.click(screen.getByRole("button", { name: "Save" }));

  expect((await screen.findByRole("alert")).textContent).toContain("Could not save title");
  expect(screen.getByRole("textbox", { name: "Recording name" })).toBeTruthy();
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
  await user.clear(screen.getByRole("textbox", { name: "Recording name" }));
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), "First title");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getAllByText("First title").length).toBeGreaterThan(0));

  await user.click(screen.getByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" }));
  const secondEditor = screen.getAllByRole("textbox", { name: "Recording name" }).at(-1)!;
  await user.clear(secondEditor);
  await user.type(secondEditor, "Second title");
  await user.click(within(secondEditor.closest(".trow")!).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.renameRecording).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText("Second title")).toBeTruthy());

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
  await user.clear(screen.getByRole("textbox", { name: "Recording name" }));
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), "First title");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getAllByText("First title").length).toBeGreaterThan(0));

  await user.click(screen.getByRole("button", { name: "Rename 2026-11-17T09-30-00.wav" }));
  const secondEditor = screen.getAllByRole("textbox", { name: "Recording name" }).at(-1)!;
  await user.clear(secondEditor);
  await user.type(secondEditor, "Second title");
  await user.click(within(secondEditor.closest(".trow")!).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.renameRecording).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText("Second title")).toBeTruthy());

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

const view = (jobs: Job[], onRefresh = vi.fn(async () => jobs)) => {
  render(<><History jobs={jobs} onOpen={vi.fn()} onRefresh={onRefresh} /><Toasts /></>);
  return onRefresh;
};
const names = () => [...document.querySelectorAll(".trow .name")].map((el) => el.textContent);

it("asks before removing, and Cancel keeps the recording", async () => {
  const user = userEvent.setup();
  view([liveJob({ title: "Planning sync" })]);
  await user.click(screen.getByRole("button", { name: "Remove" }));
  const dialog = screen.getByRole("dialog", { name: "Remove this recording?" });
  expect(dialog.textContent).toContain("“Planning sync” and its transcript will be removed from this Mac.");
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.deleteJob).not.toHaveBeenCalled();
  expect(names()).toEqual(["Planning sync"]);
});

it("removes with its files, or only from the list, and keeps the dialog open on an error", async () => {
  const user = userEvent.setup();
  vi.mocked(api.deleteJob).mockRejectedValueOnce(new Error("Disk is busy.")).mockResolvedValue({ ok: true } as never);
  const onRefresh = view([liveJob({ title: "Planning sync" })]);
  await user.click(screen.getByRole("button", { name: "Remove" }));
  const dialog = screen.getByRole("dialog");
  const files = within(dialog).getByRole("checkbox", { name: "Also delete its audio and results from disk" });
  expect((files as HTMLInputElement).checked).toBe(true);
  await user.click(within(dialog).getByRole("button", { name: "Remove" }));
  expect(api.deleteJob).toHaveBeenLastCalledWith("live-recording", true);
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Disk is busy.");

  await user.click(files);
  expect(dialog.textContent).toContain("“Planning sync” will be removed from this list. Its files stay on this Mac.");
  await user.click(within(dialog).getByRole("button", { name: "Remove" }));
  expect(api.deleteJob).toHaveBeenLastCalledWith("live-recording", false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(screen.getByText("Removed “Planning sync”")).toBeTruthy();
});

it("says that other versions stay when the newest one is removed", async () => {
  view([liveJob({ id: "a", title: "Sync", created_at: 1 }), liveJob({ id: "b", title: "Sync", created_at: 2, retry_of: "a" })]);
  await userEvent.setup().click(screen.getByRole("button", { name: "Remove" }));
  expect(screen.getByRole("dialog").textContent).toContain("1 other version stays in the list.");
});

it("groups every recording by day and searches all of them", async () => {
  const user = userEvent.setup();
  const now = Date.now() / 1000;
  view([
    ...Array.from({ length: 6 }, (_, n) => liveJob({ id: `old${n}`, title: `Old ${n}`, created_at: 1000 - n })),
    liveJob({ id: "now", title: "Fresh", created_at: now }),
  ]);
  expect(screen.getByText("7 recordings")).toBeTruthy();
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Today", "Earlier"]);
  expect(names()).toHaveLength(7);
  const search = screen.getByRole("searchbox", { name: "Search recordings" });
  await user.type(search, "old 5");
  expect(names()).toEqual(["Old 5"]);
  await user.type(search, "x");
  expect(screen.getByText("No recording matches “old 5x”.")).toBeTruthy();
});

it("sorts by the time the rows show: an import added during a recording stands above it", () => {
  view([
    liveJob({ id: "call", title: "Call", recorded_at: 36_000, created_at: 39_600 }),
    liveJob({ id: "file", title: "File", origin: "upload", created_at: 37_800 }),
  ]);
  expect(names()).toEqual(["File", "Call"]);
});

it("shows running, failed and finished recordings in the same list", async () => {
  const user = userEvent.setup();
  const now = Date.now() / 1000;
  const onRefresh = view([
    liveJob({ id: "run", title: "Running", status: "running", stage_label: "Transcribing", progress: 0.4, cancellable: true, created_at: now }),
    liveJob({ id: "bad", title: "Broken", status: "error", error: "The Mac went to sleep.", retryable: true, created_at: now - 1 }),
  ]);
  expect(names()).toEqual(["Running", "Broken"]);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
  expect(screen.getByText("The Mac went to sleep.")).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  vi.mocked(api.cancelJob).mockResolvedValue({ ok: true } as never);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  expect(screen.getByText("Cancelled")).toBeTruthy();
});

it("puts the keyboard in the search field after a recording is removed", async () => {
  const user = userEvent.setup();
  vi.mocked(api.deleteJob).mockResolvedValue({ ok: true } as never);
  const props = { onOpen: vi.fn() };
  const { rerender } = render(<History jobs={[liveJob()]} {...props} onRefresh={async () => {
    rerender(<History jobs={[]} {...props} onRefresh={vi.fn(async () => [])} />);
    return [];
  }} />);
  await user.click(screen.getByRole("button", { name: "Remove" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search recordings" }));
});
