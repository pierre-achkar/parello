import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { nativeBridge } from "../dictation/nativeBridge";
import { toast, Toasts } from "../components/ui/Toast";
import type { Brief, Job, LocalModelInstall, Transcript } from "../types";
import { KEEP_RUNNING } from "../models/preparationState";
import { Reader, relatedVersions } from "./Reader";
import { pickBriefTemplate } from "./reader/BriefTab";

vi.mock("../api", () => ({
  api: {
    getJob: vi.fn(), transcript: vi.fn(), retryJob: vi.fn(),
    audioUrl: vi.fn((id: string) => `/api/jobs/${id}/audio`),
    renameSpeakers: vi.fn(), setLineSpeaker: vi.fn(), resetSpeakers: vi.fn(),
    polishTranscript: vi.fn(), undoPolish: vi.fn(),
    installLocalModel: vi.fn(), getLocalInstall: vi.fn(), cancelLocalInstall: vi.fn(),
    checkLocalModel: vi.fn(async () => ({ size_bytes: null })),
    getBrief: vi.fn(), generateBrief: vi.fn(), tickBriefTask: vi.fn(), fileText: vi.fn(), listBriefTemplates: vi.fn(async () => ({ templates: [] })),
  },
}));

function makeReaderJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "reader-job",
    filename: "meeting.wav",
    mode: "transcribe",
    language: "auto",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "done",
    stage: "done",
    stage_label: "Finished",
    indeterminate: false,
    error: null,
    duration: 90,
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
    asr_backend: "parakeet",
    asr_model: "final-model",
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "live-model",
    ...overrides,
  };
}

function makeBrief(title: string, sourceStatus: "current" | "stale" | "unknown" = "current"): Brief {
  return {
    schema: "brief/v1",
    generated_at: "2026-11-13T10:00:00",
    provider: "local",
    model: "test-model",
    meeting: { title, date: "2026-11-13", time: "10:00", participants: [], diarized: false,
      location: null, purpose: null, absent: [] },
    summary: [title], topics: [], decisions: [], actions: [], risks: [], next_steps: [],
    next_meeting: { date: null, purpose: null, expected_inputs: [] },
    references: [],
    transcript_source: { job_id: "reader-job", sha256: "a".repeat(64) },
    source_status: sourceStatus,
  } as Brief;
}

it("finds sibling retries but excludes unrelated jobs with the same filename", () => {
  const root = makeReaderJob({ id: "a", retry_of: null, created_at: 1 });
  const first = makeReaderJob({ id: "b", retry_of: "a", created_at: 2 });
  const second = makeReaderJob({ id: "c", retry_of: "a", created_at: 3 });
  const other = makeReaderJob({ id: "x", retry_of: null, created_at: 4 });

  expect(relatedVersions([root, first, second, other], "b").map((job) => job.id))
    .toEqual(["a", "b", "c"]);
});

it("bounds version traversal for cycles and ignores missing ancestors", () => {
  const first = makeReaderJob({ id: "a", retry_of: "c", created_at: 1 });
  const second = makeReaderJob({ id: "b", retry_of: "a", created_at: 2 });
  const third = makeReaderJob({ id: "c", retry_of: "b", created_at: 3 });
  const orphan = makeReaderJob({ id: "orphan", retry_of: "missing", created_at: 4 });

  expect(relatedVersions([first, second, third], "b").map((job) => job.id))
    .toEqual(["a", "b", "c"]);
  expect(relatedVersions([orphan], "orphan").map((job) => job.id)).toEqual(["orphan"]);
  expect(relatedVersions([orphan], "missing")).toEqual([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps recovered audio gap locations visible in the transcript reader", async () => {
  const job = {
    id: "recovered-job",
    filename: "meeting.wav",
    mode: "transcribe",
    language: "auto",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "queued",
    stage: "queued",
    stage_label: "Waiting",
    indeterminate: false,
    error: null,
    duration: 2.3,
    speakers: [],
    created_at: 1,
    elapsed: 0,
    eta: null,
    progress: 0,
    outputs: [],
    cancellable: false,
    brief_generating: false,
    origin: "live",
    asr_backend: null,
    asr_model: null,
    diarization_model: null,
    live_backend: "test",
    live_model: "test-model",
    capture: {
      recovered: true,
      gaps: [
        { source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 0,
          to_timestamp_s: 0.137762041608803, duration_seconds: 0.137762041608803 },
        { source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 3.0807657083421947,
          to_timestamp_s: 3.152025666625239, duration_seconds: 0.07125995828304443 },
        { source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 6.095034999990836,
          to_timestamp_s: 6.159101749988273, duration_seconds: 0.064066749997437 },
        { source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 61,
          to_timestamp_s: 62, duration_seconds: 1 },
        { source_id: "microphone", reason: "storage_limit", timestamp_s: 62,
          message: "The local recording limit was reached; saved audio is preserved." },
      ],
    },
  } as Job;
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", lines: [], speakers: [] });

  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  const box = await screen.findByRole("alert", { name: /recording gaps/i });
  expect(box.className).toBe("note warn");
  expect(box.querySelector("strong")?.textContent).toBe("Part of the audio may be missing:");
  expect(within(box).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Microphone: less than a second is missing at 0:00",
    "Microphone: less than a second is missing at 0:03",
    "Microphone: less than a second is missing at 0:06",
    "Microphone: nothing was recorded from 1:01 to 1:02",
    "Microphone: stopped at 1:02. The recording reached its longest possible length; everything until then is saved.",
  ]);
});

it("keeps a live draft visible until the refined transcript replaces it", async () => {
  const job = {
    id: "live-job",
    filename: "meeting.wav",
    mode: "transcribe",
    language: "auto",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "queued",
    stage: "queued",
    stage_label: "Preparing",
    indeterminate: false,
    error: null,
    duration: 4,
    speakers: [],
    created_at: 1,
    elapsed: 0,
    eta: null,
    progress: 0,
    outputs: [{ name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 20 }],
    cancellable: true,
    brief_generating: false,
    origin: "live",
    asr_backend: "parakeet",
    asr_model: "parakeet-tdt-0.6b-v3",
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "parakeet-tdt-0.6b-v3",
    capture: null,
    log: [],
  } as Job;
  const finalJob = { ...job, status: "done", cancellable: false } as Job;
  let finishFinal: ((value: { kind: "plain"; lines: Array<{
    start: number; end: number; speaker: string | null; text: string;
  }>; speakers: string[] }) => void) | undefined;
  vi.mocked(api.getJob).mockResolvedValueOnce(job).mockResolvedValueOnce(finalJob);
  let finalCalls = 0;
  vi.mocked(api.transcript).mockImplementation((_id, version) => {
    if (version === "draft") return Promise.resolve({ kind: "draft", lines: [
      { start: 0, end: 2, speaker: null, text: "Live draft stays here." },
    ], speakers: [] });
    finalCalls++;
    if (finalCalls === 1) return Promise.resolve({ kind: "live", lines: [
      { start: 0, end: 2, speaker: null, text: "Live draft stays here." },
    ], speakers: [] });
    return new Promise((resolve) => { finishFinal = resolve; });
  });

  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("Live draft stays here.")).toBeTruthy();
  expect(view.container.querySelector(".reader-state strong")?.textContent).toBe("Writing the final transcript…");
  expect(view.container.querySelector(".col.wide > .provenance")).toBeNull();
  expect(view.container.querySelector(".log-details")?.hasAttribute("open")).toBe(false);
  expect(view.container.querySelector(".log-details .provenance")?.textContent).toContain(job.id);
  expect(screen.queryByText(/check the terminal/i)).toBeNull();
  expect(screen.queryByText(/Live transcript \(JSON\)/)).toBeNull();
  expect(view.container.querySelector(".tabs")).toBeNull();
  expect(view.container.querySelector(".page-head .danger")).toBeNull();
  expect(view.container.querySelector(".log-details button")?.textContent).toBe("Cancel");
  const transcriptBox = view.container.querySelector<HTMLElement>(".script");
  expect(transcriptBox).not.toBeNull();
  if (transcriptBox) transcriptBox.scrollTop = 37;

  view.rerender(<Reader jobId={job.id} jobs={[finalJob]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  await waitFor(() => expect(api.transcript).toHaveBeenCalledTimes(3));
  expect(screen.getByText("Live draft stays here.")).toBeTruthy();
  finishFinal?.({ kind: "plain", lines: [
    { start: 0, end: 2, speaker: null, text: "Refined transcript replaces it." },
  ], speakers: [] });

  expect(await screen.findByText("Refined transcript replaces it.")).toBeTruthy();
  expect(view.container.querySelector(".reader-state strong")).toBeNull();
  expect(screen.queryByText("Live draft stays here.")).toBeNull();
  expect(view.container.querySelector(".script")?.scrollTop).toBe(37);
});

it("keeps the technical line of a finished recording without a log inside Details", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", lines: [
    { start: 0, end: 2, speaker: null, text: "Finished transcript." },
  ], speakers: [] });

  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("Finished transcript.")).toBeTruthy();
  const details = view.container.querySelector(".log-details");
  expect(details?.hasAttribute("open")).toBe(false);
  const line = details?.querySelector(".provenance");
  expect(line?.textContent).toContain(job.id);
  expect(line?.textContent).toContain("live-model");
  expect(line?.textContent).toContain("final-model");
  expect(view.container.querySelectorAll(".provenance")).toHaveLength(1);
});

it("shows speaker-identification progress while keeping the live draft visible", async () => {
  const job = makeReaderJob({
    id: "speaker-meeting", status: "running", stage: "diarizing",
    stage_label: "Identifying speakers", duration: 60, elapsed: 12, eta: 20,
    progress: 0.5, cancellable: true,
    outputs: [{ name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 20 }],
  });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "live", lines: [
    { start: 0, end: 3, speaker: null, text: "Draft stays available." },
  ], speakers: [] });

  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("Draft stays available.")).toBeTruthy();
  expect(view.container.querySelector(".reader-state strong")?.textContent).toBe("Identifying speakers…");
  expect(view.container.querySelector(".reader-state")?.textContent)
    .toMatch(/This is the live draft\. The final transcript is being written\./);
});

it("refreshes active progress from the polled job list", async () => {
  const initial = makeReaderJob({
    status: "running", stage: "transcribing", stage_label: "Transcribing",
    duration: 3_600, elapsed: 2, eta: 440, progress: 0.01, cancellable: true, origin: "upload",
  });
  const updated = { ...initial, elapsed: 190, eta: 252, progress: 0.42 };
  vi.mocked(api.getJob).mockResolvedValue(initial);
  const onBack = vi.fn();
  const onRefresh = vi.fn();
  const view = render(<Reader jobId={initial.id} jobs={[initial]}
    onBack={onBack} onRefresh={onRefresh} />);

  expect(await screen.findByText(/Transcribing… 1% complete/)).toBeTruthy();
  view.rerender(<Reader jobId={initial.id} jobs={[updated]}
    onBack={onBack} onRefresh={onRefresh} />);

  expect(screen.getByText(/Transcribing… 42% complete/)).toBeTruthy();
  expect(api.getJob).toHaveBeenCalledTimes(1);
});

it("does not roll completed details back to an older polled status", async () => {
  const completed = makeReaderJob({ origin: "upload", elapsed: 190 });
  const staleRunning = {
    ...completed, status: "running", stage: "transcribing", stage_label: "Transcribing",
    elapsed: 2, progress: 0.01,
  } as Job;
  vi.mocked(api.getJob)
    .mockResolvedValueOnce(completed)
    .mockImplementationOnce(() => new Promise(() => {}));
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", lines: [
    { start: 0, end: 2, speaker: null, text: "Completed transcript." },
  ], speakers: [] });
  const onBack = vi.fn();
  const onRefresh = vi.fn();
  const view = render(<Reader jobId={completed.id} jobs={[completed]}
    onBack={onBack} onRefresh={onRefresh} />);

  expect(await screen.findByText("Completed transcript.")).toBeTruthy();
  expect(view.container.querySelector(".reader-state")).toBeNull();
  view.rerender(<Reader jobId={completed.id} jobs={[staleRunning]}
    onBack={onBack} onRefresh={onRefresh} />);

  expect(view.container.querySelector(".reader-state")).toBeNull();
  expect(screen.queryByText(/Transcribing… 1% complete/)).toBeNull();
});

it("shows a saved live draft after finalization fails and opens a new retry version", async () => {
  const job = {
    id: "failed-meeting",
    filename: "meeting.wav",
    mode: "transcribe",
    language: "de",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "error",
    stage: "failed",
    stage_label: "Failed",
    indeterminate: false,
    error: "The final model stopped.",
    duration: 20,
    speakers: [],
    created_at: 1,
    elapsed: 2,
    eta: null,
    progress: 0,
    outputs: [],
    cancellable: false,
    retryable: true,
    retry_of: null,
    brief_generating: false,
    origin: "live",
    asr_backend: "parakeet",
    asr_model: "final-model",
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "live-model",
  } as Job;
  const openJob = vi.fn();
  const onRefresh = vi.fn();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({
    kind: "draft",
    lines: [{ start: 0, end: 2, speaker: null, text: "Draft words survived." }],
    speakers: [],
    file_name: "meeting.live.json",
  });
  vi.mocked(api.retryJob).mockResolvedValue({ ...job, id: "retry-meeting", status: "queued" });

  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()}
    onOpenJob={openJob} onRefresh={onRefresh} />);

  expect(await screen.findByText("Draft words survived.")).toBeTruthy();
  expect(document.querySelector(".reader-state strong")?.textContent).toBe("Draft");
  expect(screen.getByText("The final model stopped. Your live draft is still here.")).toBeTruthy();
  expect(screen.queryByText(/There is no final transcript/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));

  await waitFor(() => expect(api.retryJob).toHaveBeenCalledWith(job.id));
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(openJob).toHaveBeenCalledWith("retry-meeting");
});

it("ignores a late final transcript after the live job is cancelled", async () => {
  const running = {
    id: "cancelled-meeting",
    filename: "meeting.wav",
    mode: "transcribe",
    language: "en",
    detected_language: null,
    transcript_language: null,
    num_speakers: null,
    status: "running",
    stage: "transcribing",
    stage_label: "Transcribing",
    indeterminate: false,
    error: null,
    duration: 20,
    speakers: [],
    created_at: 1,
    elapsed: 2,
    eta: 15,
    progress: 0.3,
    outputs: [],
    cancellable: true,
    retryable: false,
    retry_of: null,
    brief_generating: false,
    origin: "live",
    asr_backend: "parakeet",
    asr_model: "final-model",
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "live-model",
  } as Job;
  const cancelled = {
    ...running, status: "cancelled", stage: "cancelled", cancellable: false, retryable: true,
  } as Job;
  let finishLate: ((value: {
    kind: "plain";
    lines: Array<{ start: number; end: number; speaker: string | null; text: string }>;
    speakers: string[];
  }) => void) | undefined;
  const onBack = vi.fn();
  const onRefresh = vi.fn();
  vi.mocked(api.getJob).mockResolvedValueOnce(running).mockResolvedValueOnce(cancelled);
  vi.mocked(api.transcript)
    .mockImplementationOnce(() => new Promise((resolve) => { finishLate = resolve; }))
    .mockResolvedValueOnce({ kind: "draft", lines: [
      { start: 0, end: 2, speaker: null, text: "Saved draft after cancellation." },
    ], speakers: [], file_name: "meeting.live.json" });

  const view = render(<Reader jobId={running.id} jobs={[running]}
    onBack={onBack} onRefresh={onRefresh} />);
  await waitFor(() => expect(api.transcript).toHaveBeenCalledTimes(1));

  view.rerender(<Reader jobId={cancelled.id} jobs={[cancelled]}
    onBack={onBack} onRefresh={onRefresh} />);
  expect(await screen.findByText("Saved draft after cancellation.")).toBeTruthy();
  finishLate?.({ kind: "plain", lines: [
    { start: 0, end: 2, speaker: null, text: "Late final result must stay hidden." },
  ], speakers: [] });

  await waitFor(() => expect(screen.queryByText("Late final result must stay hidden.")).toBeNull());
  expect(screen.getByText("Saved draft after cancellation.")).toBeTruthy();
  expect(screen.getByText("This transcription was cancelled. Your live draft is still here.")).toBeTruthy();
  expect(screen.queryByText(/There is no final transcript/)).toBeNull();
});

it("shows a transcript fetch failure and retries without leaving the reader", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript)
    .mockRejectedValueOnce(new Error("Backend is offline."))
    .mockResolvedValueOnce({ kind: "plain", lines: [
      { start: 3, end: 4, speaker: null, text: "Back online." },
    ], speakers: [] });
  const onBack = vi.fn();

  render(<Reader jobId={job.id} jobs={[job]} onBack={onBack}
    onRefresh={vi.fn()} />);

  expect((await screen.findByRole("alert")).textContent).toContain("Could not load the transcript: Backend is offline. ");
  expect(screen.getByRole("alert").textContent).not.toContain("..");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));

  expect(await screen.findByText("Back online.")).toBeTruthy();
  expect(api.transcript).toHaveBeenCalledTimes(2);
  expect(onBack).not.toHaveBeenCalled();
});

it("shows a job fetch failure and retries instead of navigating away", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob)
    .mockRejectedValueOnce(new Error("Backend is offline."))
    .mockResolvedValueOnce(job);
  vi.mocked(api.transcript).mockResolvedValue({
    kind: "plain", lines: [{ start: 0, end: 1, speaker: null, text: "Loaded meeting." }], speakers: [],
  });
  const onBack = vi.fn();

  render(<Reader jobId={job.id} jobs={[job]} onBack={onBack}
    onRefresh={vi.fn()} />);

  expect((await screen.findByRole("alert")).textContent).toMatch(/this recording could not be opened.*backend is offline/i);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));

  expect(await screen.findByText("Loaded meeting.")).toBeTruthy();
  expect(api.getJob).toHaveBeenCalledTimes(2);
  expect(onBack).not.toHaveBeenCalled();
});

it("hides the previous meeting until the newly selected job has loaded", async () => {
  const first = makeReaderJob({ id: "first-meeting", filename: "first.wav" });
  const second = makeReaderJob({ id: "second-meeting", filename: "second.wav" });
  let finishFirst: ((value: { kind: "plain"; lines: Array<{
    start: number; end: number; speaker: string | null; text: string;
  }>; speakers: string[] }) => void) | undefined;
  let finishSecond: ((value: { kind: "plain"; lines: Array<{
    start: number; end: number; speaker: string | null; text: string;
  }>; speakers: string[] }) => void) | undefined;
  let finishSecondJob: ((value: Job) => void) | undefined;
  vi.mocked(api.getJob).mockImplementation((id) => id === first.id
    ? Promise.resolve(first)
    : new Promise((resolve) => { finishSecondJob = resolve; }));
  vi.mocked(api.transcript).mockImplementation((id) => new Promise((resolve) => {
    if (id === first.id) finishFirst = resolve;
    else finishSecond = resolve;
  }));

  const view = render(<Reader jobId={first.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  await waitFor(() => expect(finishFirst).toBeDefined());
  finishFirst?.({ kind: "plain", lines: [
    { start: 0, end: 1, speaker: null, text: "First meeting text." },
  ], speakers: [] });
  expect(await screen.findByText("First meeting text.")).toBeTruthy();

  view.rerender(<Reader jobId={second.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(screen.queryByText("First meeting text.")).toBeNull();
  expect(view.container.querySelector("audio")).toBeNull();

  finishSecondJob?.(second);
  await waitFor(() => expect(finishSecond).toBeDefined());
  finishSecond?.({ kind: "plain", lines: [
    { start: 0, end: 1, speaker: null, text: "Second meeting text." },
  ], speakers: [] });
  expect(await screen.findByText("Second meeting text.")).toBeTruthy();
  expect(screen.queryByText("First meeting text.")).toBeNull();
  expect(api.audioUrl).toHaveBeenLastCalledWith(second.id);
});

it("explains when a completed meeting has no saved transcript", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", lines: [], speakers: [] });

  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()}
    onRefresh={vi.fn()} />);

  expect(await screen.findByText("No saved transcript yet.")).toBeTruthy();
});

it("navigates linked versions without auto-switching when a retry appears", async () => {
  const root = makeReaderJob({ id: "root-job", created_at: 1, retry_of: null,
    outputs: [{ name: "meeting.srt", label: "Subtitles", rank: 7, size: 12 }] });
  const selected = makeReaderJob({ id: "selected-job", created_at: 2, retry_of: root.id });
  const later = makeReaderJob({ id: "later-job", created_at: 3, retry_of: root.id });
  vi.mocked(api.getJob).mockImplementation(async (id) => id === root.id ? root : selected);
  vi.mocked(api.transcript).mockImplementation(async (id) => ({
    kind: "plain", lines: [{ start: 61, end: 62, speaker: null, text: `${id} transcript.` }], speakers: [],
  }));
  const onOpenJob = vi.fn();
  const onBack = vi.fn();
  const view = render(<Reader jobId={selected.id} jobs={[root, selected]}
    onBack={onBack} onOpenJob={onOpenJob} onRefresh={vi.fn()} />);

  const versionPicker = await screen.findByRole("combobox", { name: "Transcript version" }) as HTMLSelectElement;
  expect(versionPicker.value).toBe(selected.id);
  expect(versionPicker.options).toHaveLength(2);
  expect(view.container.querySelector(".provenance")?.textContent).toContain(selected.id);

  view.rerender(<Reader jobId={selected.id} jobs={[root, selected, later]}
    onBack={onBack} onOpenJob={onOpenJob} onRefresh={vi.fn()} />);
  expect(versionPicker.value).toBe(selected.id);
  expect(onOpenJob).not.toHaveBeenCalled();
  expect(versionPicker.options).toHaveLength(3);

  fireEvent.change(versionPicker, { target: { value: root.id } });
  expect(onOpenJob).toHaveBeenCalledWith(root.id);
  view.rerender(<Reader jobId={root.id} jobs={[root, selected, later]}
    onBack={onBack} onOpenJob={onOpenJob} onRefresh={vi.fn()} />);

  expect(await screen.findByText(`${root.id} transcript.`)).toBeTruthy();
  expect(view.container.querySelector("audio")?.getAttribute("src"))
    .toBe(`/api/jobs/${root.id}/audio`);
  expect(api.transcript).toHaveBeenLastCalledWith(root.id);
  expect(api.audioUrl).toHaveBeenLastCalledWith(root.id);
});

it("disables version selection when no navigation callback is available", async () => {
  const root = makeReaderJob({ id: "root-job", retry_of: null });
  const retry = makeReaderJob({ id: "retry-job", retry_of: root.id, created_at: 2 });
  vi.mocked(api.getJob).mockResolvedValue(retry);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", lines: [], speakers: [] });

  render(<Reader jobId={retry.id} jobs={[root, retry]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByRole("combobox", { name: "Transcript version" })).toHaveProperty("disabled", true);
});

async function openSearch() {
  fireEvent.click(await screen.findByRole("button", { name: "Find in transcript" }));
  return screen.getByRole("searchbox", { name: "Find in transcript" });
}

it("searches Unicode and seeks to absolute timestamps with click and keyboard", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 3661.25, end: 3662.5, speaker: "Jörg", text: "Nicht 13, sondern 30 Grüße." },
    { start: 3700, end: 3701, speaker: null, text: "Other words." },
  ] });
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  const search = await openSearch();
  fireEvent.change(search, { target: { value: "Grüße" } });

  const matchingLine = view.container.querySelector('.ln[data-i="0"]') as HTMLElement;
  const otherLine = view.container.querySelector('.ln[data-i="1"]') as HTMLElement;
  expect(matchingLine.className).not.toContain("is-dim");
  expect(otherLine.className).toContain("is-dim");
  const audio = view.container.querySelector("audio") as HTMLAudioElement;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

  fireEvent.click(matchingLine);
  expect(audio.currentTime).toBeCloseTo(3661.25);

  // A native <button>: Enter and Space activate it as a click in the web view.
  const seekButton = screen.getByRole("button", { name: "Seek to 1:01:01" });
  expect(seekButton.tagName).toBe("BUTTON");
  audio.currentTime = 0;
  fireEvent.click(seekButton);
  expect(audio.currentTime).toBeCloseTo(3661.25);
});

it("switches to a saved live draft and seeks through the speaker ribbon on long recordings", async () => {
  const job = makeReaderJob({ duration: 90 * 60, outputs: [
    { name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 128 },
  ] });
  const final = { kind: "diarized" as const, speakers: ["A", "B"], lines: [
    { start: 0, end: 300, speaker: "A", text: "Final opening." },
    { start: 2700, end: 3000, speaker: "B", text: "Final middle." },
    { start: 5100, end: 5400, speaker: "A", text: "Final ending." },
  ] };
  const draft = { kind: "draft" as const, speakers: [], lines: [
    { start: 0, end: 301, speaker: null, text: "Live opening." },
  ] };
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockImplementation((_id, version) =>
    Promise.resolve(version === "draft" ? draft : final));
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Live draft" }));
  expect(await screen.findByText("Live opening.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Final" }));
  expect(await screen.findByText("Final middle.")).toBeTruthy();

  const ribbon = view.container.querySelector('[role="slider"][aria-label="Speaker timeline"]') as HTMLElement;
  expect(ribbon).toBeTruthy();
  const middleTurn = ribbon.querySelector('[data-speaker="B"]') as HTMLElement;
  expect(middleTurn.style.left).toBe("50%");

  const audio = view.container.querySelector("audio") as HTMLAudioElement;
  vi.spyOn(ribbon, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, right: 600, top: 0, bottom: 12, width: 600, height: 12,
    toJSON: () => ({}),
  });
  fireEvent.click(ribbon, { clientX: 300, clientY: 10 });
  expect(audio.currentTime).toBe(2700);
});

it("opens the same transcription folder for the live draft and final transcript", async () => {
  const job = makeReaderJob({ outputs: [
    { name: "meeting.diarized.txt", label: "Speaker transcript", rank: 1, size: 80 },
    { name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 128 },
  ] });
  const final = { kind: "diarized" as const, speakers: ["Speaker 1"], lines: [
    { start: 0, end: 2, speaker: "Speaker 1", text: "Final transcript." },
  ] };
  const draft = { kind: "draft" as const, file_name: "meeting.live.json", speakers: [], lines: [
    { start: 0, end: 2, speaker: null, text: "Live draft." },
  ] };
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockImplementation((_id, version) =>
    Promise.resolve(version === "draft" ? draft : final));
  const reveal = vi.spyOn(nativeBridge, "openOutputFolder").mockResolvedValue({ revealed: true });
  render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Live draft" }));
  expect(await screen.findByText("Live draft.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open in Finder" }));

  await waitFor(() => expect(reveal).toHaveBeenCalledWith(job.id));
  fireEvent.click(screen.getByRole("button", { name: "Final" }));
  expect(await screen.findByText("Final transcript.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open in Finder" }));
  await waitFor(() => expect(reveal).toHaveBeenCalledTimes(2));
  expect(reveal).toHaveBeenLastCalledWith(job.id);
});

it("puts transcript tabs, search and Open in Finder in the reader toolbar", async () => {
  const job = makeReaderJob({ outputs: [
    { name: "meeting.diarized.txt", label: "Speaker transcript", rank: 1, size: 80 },
    { name: "meeting.srt", label: "Subtitles", rank: 2, size: 40 },
  ] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "diarized", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "A transcript line." },
  ] });
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  const toolbar = await screen.findByRole("group", { name: "Transcript tools" });
  expect(screen.getByRole("button", { name: "Find in transcript" })).toBeTruthy();
  expect(within(toolbar).getByRole("button", { name: "Open in Finder" })).toBeTruthy();
  expect(toolbar.querySelector(".reader-export")).toBeNull();
  expect(view.container.querySelector("a[download]")).toBeNull();
  expect(screen.getByRole("button", { name: "Transcript" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Brief" })).toBeTruthy();
});

it("keeps Open in Finder in the toolbar and keeps audio and search across tabs", async () => {
  const job = makeReaderJob({ outputs: [
    { name: "meeting.diarized.txt", label: "Speaker transcript", rank: 1, size: 80 },
  ] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "diarized", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "A transcript line." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(null as never);
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  const toolbar = await screen.findByRole("group", { name: "Transcript tools" });
  expect(toolbar.contains(screen.getByRole("button", { name: "Open in Finder" }))).toBe(true);
  expect(toolbar.querySelector(".reader-export")).toBeNull();
  expect(screen.getByRole("heading", { name: "Transcript" })).toBeTruthy();
  const audio = view.container.querySelector("audio");
  fireEvent.change(await openSearch(), { target: { value: "line" } });

  const briefTab = screen.getByRole("button", { name: "Brief" });
  briefTab.focus();
  fireEvent.click(briefTab);
  expect(screen.getByRole("heading", { name: "Meeting brief" })).toBeTruthy();
  expect(view.container.querySelector("audio")).toBe(audio);
  expect(document.activeElement).toBe(briefTab);
  expect(screen.queryByRole("searchbox", { name: "Find in transcript" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
  expect(view.container.querySelector("audio")).toBe(audio);
  expect((screen.getByRole("searchbox", { name: "Find in transcript" }) as HTMLInputElement).value).toBe("line");
});

it("shows speaker rename failures inline and keeps the editor usable", async () => {
  const job = makeReaderJob({ speakers: ["Speaker 1"] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({
    kind: "diarized", speakers: ["Speaker 1"], lines: [
      { start: 0, end: 1, speaker: "Speaker 1", text: "Hello." },
    ],
  });
  vi.mocked(api.renameSpeakers).mockRejectedValue(new Error("That speaker name is already used."));
  const alert = vi.fn();
  vi.stubGlobal("alert", alert);

  render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Speaker 1" }));
  const editor = screen.getByRole("textbox", { name: "Speaker name" });
  fireEvent.change(editor, { target: { value: "Jörg" } });
  fireEvent.keyDown(editor, { key: "Enter" });

  expect((await screen.findByRole("alert")).textContent)
    .toContain("That speaker name is already used.");
  expect(alert).not.toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "Speaker 1" })).toBeTruthy();
});

it("marks stale briefs and regenerates only after an explicit request", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(makeBrief("Older meeting brief", "stale"));
  vi.mocked(api.generateBrief).mockResolvedValue(makeBrief("Updated meeting brief"));
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  expect(await screen.findByText("This brief uses an older transcript. Regenerate to update it.")).toBeTruthy();
  expect(screen.getByText("Older meeting brief")).toBeTruthy();
  expect(api.generateBrief).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));

  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "auto");
  expect(await screen.findByText("Updated meeting brief")).toBeTruthy();
  expect(view.container.textContent).not.toContain("This brief uses an older transcript.");
});

it("explains unverified legacy briefs and leaves them readable", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(makeBrief("Legacy meeting brief", "unknown"));
  const view = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));

  expect(await screen.findByText("Transcript source could not be verified.")).toBeTruthy();
  expect(screen.getByText("Legacy meeting brief")).toBeTruthy();
  expect(view.container.textContent).not.toContain("older transcript");
});

it("does not show another version's brief while the selected version loads", async () => {
  const first = makeReaderJob({ id: "first-version", retry_of: null });
  const second = makeReaderJob({ id: "second-version", retry_of: first.id, created_at: 2 });
  vi.mocked(api.getJob).mockImplementation(async (id) => id === first.id ? first : second);
  vi.mocked(api.transcript).mockImplementation(async (id) => ({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: `${id} transcript.` },
  ] }));
  let finishFirst: ((brief: Brief | null) => void) | undefined;
  let finishSecond: ((brief: Brief | null) => void) | undefined;
  vi.mocked(api.getBrief).mockImplementation((id) => new Promise((resolve) => {
    if (id === first.id) finishFirst = resolve;
    else finishSecond = resolve;
  }));

  const view = render(<Reader jobId={first.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  await waitFor(() => expect(finishFirst).toBeDefined());
  view.rerender(<Reader jobId={second.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  await waitFor(() => expect(finishSecond).toBeDefined());

  finishSecond?.(makeBrief("Second version brief"));
  expect(await screen.findByText("Second version brief")).toBeTruthy();
  finishFirst?.(makeBrief("First version brief"));

  await waitFor(() => expect(screen.queryByText("First version brief")).toBeNull());
  expect(screen.getByText("Second version brief")).toBeTruthy();
});

it("shows the empty brief action without importing a sibling's brief", async () => {
  const first = makeReaderJob({ id: "first-version", retry_of: null });
  const second = makeReaderJob({ id: "second-version", retry_of: first.id, created_at: 2 });
  vi.mocked(api.getJob).mockImplementation(async (id) => id === first.id ? first : second);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockImplementation(async (id) => id === first.id
    ? makeBrief("First version brief") : null);
  const view = render(<Reader jobId={first.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  expect(await screen.findByText("First version brief")).toBeTruthy();

  view.rerender(<Reader jobId={second.id} jobs={[first, second]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("No brief yet. Generate one from the transcript and the speaker labels above.")).toBeTruthy();
  expect(screen.queryByText("First version brief")).toBeNull();
  expect(api.generateBrief).not.toHaveBeenCalled();
});

it("offers to download a missing model instead of generating a brief", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(null);
  const running = { state: "downloading" as const, model: "gemma4:e4b", completed: 37, total: 100, message: "" };
  vi.mocked(api.getLocalInstall).mockResolvedValueOnce({ ...running, state: "idle", model: null })
    .mockResolvedValue({ ...running, state: "ready" });
  vi.mocked(api.installLocalModel).mockResolvedValue(running);
  const onInstalled = vi.fn();
  render(<Reader jobId={job.id} jobs={[job]} polishModel="gemma4:e4b"
    missingModel={{ size: "9.5 GB", onInstalled }} onBack={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  expect(await screen.findByText("The local AI model isn’t downloaded yet. Parello uses it to write briefs.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Generate brief" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Download (9.5 GB)" }));
  expect(api.installLocalModel).toHaveBeenCalledWith("gemma4:e4b");
  expect((await screen.findByText("Downloading… 37% of 0.1 GB")).getAttribute("role")).toBe("status");
  expect(screen.getByText(KEEP_RUNNING)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel download" })).toBeTruthy();
  await waitFor(() => expect(onInstalled).toHaveBeenCalledOnce(), { timeout: 3000 });
});

/** The Brief tab with the model reported missing, while the download status is as given. */
async function openMissingModelBrief(...states: LocalModelInstall[]) {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(null);
  vi.mocked(api.getLocalInstall).mockReset();
  for (const state of states.slice(0, -1)) vi.mocked(api.getLocalInstall).mockResolvedValueOnce(state);
  vi.mocked(api.getLocalInstall).mockResolvedValue(states[states.length - 1]);
  const onInstalled = vi.fn();
  render(<Reader jobId={job.id} jobs={[job]} polishModel="gemma4:e4b"
    missingModel={{ size: "9.5 GB", onInstalled }} onBack={vi.fn()} onRefresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  await screen.findByText("The local AI model isn’t downloaded yet. Parello uses it to write briefs.");
  return onInstalled;
}
const readyInstall: LocalModelInstall = { state: "ready", model: "gemma4:e4b", completed: 100, total: 100, message: "" };

it("looks again when the model finished downloading while the Brief tab was away", async () => {
  const onInstalled = await openMissingModelBrief(readyInstall);
  await waitFor(() => expect(onInstalled).toHaveBeenCalledOnce());
});

it("ignores a finished download of another model", async () => {
  const onInstalled = await openMissingModelBrief({ ...readyInstall, model: "smollm:135m" });
  await act(async () => {});
  expect(api.getLocalInstall).toHaveBeenCalled();
  expect(onInstalled).not.toHaveBeenCalled();
});

it("looks again only once for a download it watched finishing", async () => {
  const onInstalled = await openMissingModelBrief({ ...readyInstall, state: "downloading", completed: 37 }, readyInstall);
  await waitFor(() => expect(onInstalled).toHaveBeenCalled(), { timeout: 3000 });
  await act(async () => {});
  expect(onInstalled).toHaveBeenCalledOnce();
});

it("says not to quit only while the model is downloading, not while the download is cancelled", async () => {
  await openMissingModelBrief({ ...readyInstall, state: "cancelling", completed: 37 });
  expect(await screen.findByText("Cancelling…")).toBeTruthy();
  expect(screen.queryByText(KEEP_RUNNING)).toBeNull();
});

it("refreshes brief staleness after a speaker rename while the brief tab is open", async () => {
  const job = makeReaderJob({ speakers: ["Speaker 1"] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "diarized", speakers: ["Speaker 1"], lines: [
    { start: 0, end: 1, speaker: "Speaker 1", text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief)
    .mockResolvedValueOnce(makeBrief("Current brief"))
    .mockResolvedValueOnce(makeBrief("Current brief", "stale"));
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Jörg"] });
  render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  expect(await screen.findByText("Current brief")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Speaker 1" }));
  const editor = screen.getByRole("textbox", { name: "Speaker name" });
  fireEvent.change(editor, { target: { value: "Jörg" } });
  fireEvent.keyDown(editor, { key: "Enter" });

  expect(await screen.findByText("This brief uses an older transcript. Regenerate to update it.")).toBeTruthy();
  expect(api.getBrief).toHaveBeenCalledTimes(2);
  expect(api.generateBrief).not.toHaveBeenCalled();
});

function speakerTranscript(edits = false) {
  return { kind: "diarized" as const, speakers: ["Speaker 1", "Speaker 2"], speaker_edits: edits, lines: [
    { start: 0, end: 1, speaker: "Speaker 1", text: "First.", index: 0 },
    { start: 1, end: 2, speaker: "Speaker 2", text: "Second.", index: 1 },
  ] };
}

async function renderSpeakerReader(edits = false) {
  const job = makeReaderJob({ speakers: ["Speaker 1", "Speaker 2"] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue(speakerTranscript(edits));
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  await screen.findByText("First.");
  return job;
}

function typeNewName(from: string, to: string) {
  fireEvent.click(screen.getByRole("button", { name: from }));
  const editor = screen.getByRole("textbox", { name: "Speaker name" });
  fireEvent.change(editor, { target: { value: to } });
  fireEvent.keyDown(editor, { key: "Enter" });
}

it("asks before merging a speaker into another and merges on confirm", async () => {
  const job = await renderSpeakerReader();
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Speaker 2"] });
  vi.mocked(api.transcript).mockResolvedValue({ kind: "diarized", speakers: ["Speaker 2"], speaker_edits: true,
    lines: speakerTranscript().lines.map((line) => ({ ...line, speaker: "Speaker 2" })) });
  typeNewName("Speaker 1", "Speaker 2");
  const dialog = screen.getByRole("dialog", { name: "Merge Speaker 1 into Speaker 2?" });
  expect(dialog.textContent).toContain("Their lines will be combined. You can undo this with Reset speakers.");
  expect(api.renameSpeakers).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
  await waitFor(() => expect(api.renameSpeakers).toHaveBeenCalledWith(job.id, { "Speaker 1": "Speaker 2" }, true));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement?.classList.contains("who")).toBe(true);
});

it("changes nothing when the merge is cancelled", async () => {
  await renderSpeakerReader();
  typeNewName("Speaker 1", "Speaker 2");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Speaker 1" }));
  expect(api.renameSpeakers).not.toHaveBeenCalled();
});

it("renames without merge flag when the name is new", async () => {
  const job = await renderSpeakerReader();
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Anna", "Speaker 2"] });
  typeNewName("Speaker 1", "Anna");
  await waitFor(() => expect(api.renameSpeakers).toHaveBeenCalledWith(job.id, { "Speaker 1": "Anna" }, false));
});

it("moves one line to another speaker without seeking", async () => {
  const job = await renderSpeakerReader();
  vi.mocked(api.setLineSpeaker).mockResolvedValue({ ok: true, speakers: ["Speaker 1", "Speaker 2"] });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  // Clicking anywhere else closes the menu without changing the speaker.
  fireEvent.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[0]);
  expect(screen.getByRole("menu").textContent).toContain("Who said this?");
  fireEvent.click(document.querySelector(".rt-scrim")!);
  expect(screen.queryByRole("menu")).toBeNull();

  fireEvent.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[0]);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Speaker 2" }));
  await waitFor(() => expect(api.setLineSpeaker).toHaveBeenCalledWith(job.id, 0, "Speaker 2"));
  expect(play).not.toHaveBeenCalled();
});

it("offers a new speaker for a line", async () => {
  const job = await renderSpeakerReader();
  vi.mocked(api.setLineSpeaker).mockResolvedValue({ ok: true, speakers: [] });
  fireEvent.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[1]);
  fireEvent.click(screen.getByRole("menuitem", { name: "New speaker…" }));
  const field = screen.getByRole("textbox", { name: "Name for the new speaker" });
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: " Maya " } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(api.setLineSpeaker).toHaveBeenCalledWith(job.id, 1, "Maya"));
});

it("shows Reset speakers only after edits and confirms before resetting", async () => {
  await renderSpeakerReader(false);
  expect(screen.queryByRole("button", { name: "Reset speakers" })).toBeNull();
  cleanup();
  const job = await renderSpeakerReader(true);
  vi.mocked(api.resetSpeakers).mockResolvedValue({ ok: true, speakers: [] });
  fireEvent.click(screen.getByRole("button", { name: "Reset speakers" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(api.resetSpeakers).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Reset speakers" }));
  expect(screen.getByRole("dialog").textContent)
    .toContain("Reset all speaker names and changes to what Parello first detected?");
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  await waitFor(() => expect(api.resetSpeakers).toHaveBeenCalledWith(job.id));
});

it("keeps speaker color slots through renames, merges and new speakers", async () => {
  const { speakerColors } = await import("./Reader");
  let slots = speakerColors(new Map(), ["Speaker 1", "Speaker 2"]);
  expect([...slots]).toEqual([["Speaker 1", 0], ["Speaker 2", 1]]);
  // Line 1 moves to a new speaker who now appears first: nobody else changes color.
  slots = speakerColors(slots, ["Speaker 3", "Speaker 2", "Speaker 1"]);
  expect(slots.get("Speaker 1")).toBe(0);
  expect(slots.get("Speaker 2")).toBe(1);
  expect(slots.get("Speaker 3")).toBe(2);
  // Merge Speaker 3 back: its slot is freed, the others keep theirs.
  slots = speakerColors(slots, ["Speaker 1", "Speaker 2"]);
  expect([...slots.values()]).toEqual([0, 1]);
  // A later new speaker reuses the lowest free slot.
  expect(speakerColors(slots, ["Speaker 1", "Speaker 2", "Ana"]).get("Ana")).toBe(2);
});

it("shows a note instead of the player when the retention setting deleted the audio", async () => {
  const job = makeReaderJob({ audio_deleted_at: 1_700_000_000, retryable: false });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", lines: [], speakers: [] });
  const { container } = render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(await screen.findByText("Audio deleted by your retention setting.")).toBeTruthy();
  expect(container.querySelector("audio")).toBeNull();
});

it("sends the chosen brief template, remembers it, and renders a sections brief", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(null);
  vi.mocked(api.listBriefTemplates).mockResolvedValue({ templates: [
    { id: "protocol", name: "Meeting protocol", prompt: "", builtin: true },
    { id: "stand-up", name: "Stand-up", prompt: "", builtin: true },
  ] });
  vi.mocked(api.generateBrief).mockResolvedValue({
    ...makeBrief("Standup"), schema: "brief/sections-v1", template: { id: "stand-up", name: "Stand-up" },
    sections: [{ title: "Blockers", items: ["Waiting on infra"] }, { title: "Done", items: [] }],
  });
  const remember = vi.fn();
  render(<Reader jobId={job.id} jobs={[job]} onBriefTemplate={remember}
    onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  const select = await screen.findByLabelText("Template");
  await screen.findByRole("option", { name: "Stand-up" });
  fireEvent.change(select, { target: { value: "stand-up" } });
  expect(remember).toHaveBeenCalledWith("stand-up");
  expect(api.generateBrief).not.toHaveBeenCalled();   // nothing to rewrite yet
  fireEvent.click(screen.getByRole("button", { name: "Generate brief" }));

  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "stand-up", "auto");
  expect(await screen.findByText("Waiting on infra")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Blockers" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Done" })).toBeTruthy();
  expect(screen.getByLabelText("Template")).toHaveProperty("value", "stand-up");

  // A template saved in Settings shows up without leaving the Brief tab.
  vi.mocked(api.listBriefTemplates).mockResolvedValue({ templates: [
    { id: "protocol", name: "Meeting protocol", prompt: "", builtin: true },
    { id: "retro", name: "Retro", prompt: "", builtin: false },
  ] });
  window.dispatchEvent(new Event("brief-templates-changed"));
  expect(await screen.findByRole("option", { name: "Retro" })).toBeTruthy();
});

function slotOf(element: Element | null) {
  return /slot-(\d)/.exec(element?.closest("[class*='slot-']")?.className ?? "")?.[1];
}

it("colours line names and chips with the ribbon's slots, stable through a rename", async () => {
  const job = makeReaderJob({ speakers: ["Ann", "Ben"] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  const lines = (a: string) => [
    { start: 0, end: 10, speaker: a, text: "One." },
    { start: 10, end: 20, speaker: "Ben", text: "Two." },
    { start: 20, end: 30, speaker: a, text: "Three." },
  ];
  vi.mocked(api.transcript).mockResolvedValueOnce({ kind: "diarized", speakers: ["Ann", "Ben"], lines: lines("Ann") });
  vi.mocked(api.transcript).mockResolvedValue({ kind: "diarized", speakers: ["Jörg", "Ben"], lines: lines("Jörg") });
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Jörg", "Ben"] });

  const { container } = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  const chip = await screen.findByRole("button", { name: "Ann" });
  const ribbon = () => [...container.querySelectorAll(".speaker-turn")]
    .map((turn) => /speaker-turn--(\d)/.exec(turn.className)?.[1]);
  const names = () => [...container.querySelectorAll(".ln .who")].map(slotOf);

  expect(names()).toEqual(ribbon());
  expect(names()).toEqual(["0", "1", "0"]);
  expect(slotOf(chip)).toBe("0");
  expect(chip.querySelector(".dot")?.getAttribute("aria-hidden")).toBe("true");
  expect(slotOf(screen.getByRole("button", { name: "Ben" }))).toBe("1");

  fireEvent.click(chip);
  const editor = screen.getByRole("textbox", { name: "Speaker name" });
  fireEvent.change(editor, { target: { value: "Jörg" } });
  fireEvent.keyDown(editor, { key: "Enter" });

  expect(slotOf(await screen.findByRole("button", { name: "Jörg" }))).toBe("0");
  expect(names()).toEqual(["0", "1", "0"]);
  expect(ribbon()).toEqual(["0", "1", "0"]);
});

it("reuses the four colours in order for a fifth speaker, everywhere alike", async () => {
  const job = makeReaderJob({ speakers: ["A", "B", "C", "D", "E"] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({
    kind: "diarized", speakers: ["A", "B", "C", "D", "E"],
    lines: ["A", "B", "C", "D", "E"].map((speaker, i) => ({ start: i * 10, end: i * 10 + 10, speaker, text: speaker })),
  });
  const { container } = render(<Reader jobId={job.id} jobs={[job]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  await screen.findByRole("button", { name: "E" });

  expect([...container.querySelectorAll(".ln .who")].map(slotOf)).toEqual(["0", "1", "2", "3", "0"]);
  expect([...container.querySelectorAll(".speaker-turn")]
    .map((turn) => /speaker-turn--(\d)/.exec(turn.className)?.[1]))
    .toEqual(["0", "1", "2", "3", "4"].map((slot) => String(Number(slot) % 4)));
});

it("transcribes again with the shared model", async () => {
  const job = makeReaderJob({ retryable: true });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Text." }] });
  vi.mocked(api.retryJob).mockResolvedValue({ ...job, id: "new-version" });
  const onOpenJob = vi.fn();
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()}
    onRefresh={vi.fn()} onOpenJob={onOpenJob} />);

  fireEvent.click(await screen.findByRole("button", { name: "Transcribe again" }));

  await waitFor(() => expect(api.retryJob).toHaveBeenCalledWith(job.id));
  expect(onOpenJob).toHaveBeenCalledWith("new-version");
});

it("hides Transcribe again when the audio is gone; the note says why", async () => {
  const job = makeReaderJob({ retryable: false, audio_deleted_at: 5 });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Text." }] });
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("Audio deleted by your retention setting.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Transcribe again" })).toBeNull();
  expect(screen.queryByRole("button", { name: /run transcription again|retry from saved audio/i })).toBeNull();
});

const polishFinal = { kind: "diarized" as const, speakers: ["A"], lines: [
  { start: 0, end: 2, speaker: "A", text: "um hello there", index: 0 },
] };
const polishedCopy = { ...polishFinal, kind: "polished" as const, lines: [
  { start: 0, end: 2, speaker: "A", text: "Hello there.", index: 0 },
] };

function mockPolish(polished: typeof polishedCopy | null) {
  vi.mocked(api.transcript).mockImplementation((_id, version) => Promise.resolve(
    version === "polished"
      ? (polished ?? { kind: "none" as const, lines: [], speakers: [] })
      : polishFinal));
}

it("offers Polish transcript, then Polish again once a polished copy exists", async () => {
  const job = makeReaderJob({ origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  const first = render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(await screen.findByRole("button", { name: "Polish transcript" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Polished" })).toBeNull();
  first.unmount();

  mockPolish(polishedCopy);
  const withFile = makeReaderJob({ origin: "upload", outputs: [
    { name: "meeting.polished.json", label: "Polished transcript (JSON)", rank: 10, size: 9 }] });
  vi.mocked(api.getJob).mockResolvedValue(withFile);
  render(<Reader jobId={job.id} jobs={[withFile]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(await screen.findByRole("button", { name: "Polish again" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Original" })).toBeTruthy();
});

it("opens a polished transcript polished, and the original is one click away", async () => {
  const outputs = [{ name: "meeting.polished.json", label: "Polished transcript (JSON)", rank: 10, size: 9 }];
  const jobs = ["job-1", "job-2"].map((id) => makeReaderJob({ id, origin: "upload", outputs }));
  vi.mocked(api.getJob).mockImplementation(async (id) => jobs.find((job) => job.id === id)!);
  mockPolish(polishedCopy);
  const reader = (jobId: string) => <Reader jobId={jobId} jobs={jobs} onBack={vi.fn()} onRefresh={vi.fn()} />;
  const view = render(reader("job-1"));

  expect(await screen.findByText("Hello there.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Polished" }).getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector(".polish-bar, .is-polished")).toBeNull();   // nothing marked just to read it
  fireEvent.click(screen.getByRole("button", { name: "Original" }));
  expect(screen.getByText("um hello there")).toBeTruthy();
  // Going back also shows what polishing changed.
  fireEvent.click(screen.getByRole("button", { name: "Polished" }));
  expect(screen.getByText(/1 line changed/)).toBeTruthy();
  expect(document.querySelectorAll(".is-polished").length).toBe(1);

  fireEvent.click(screen.getByRole("button", { name: "Original" }));
  view.rerender(reader("job-2"));
  expect(await screen.findByText("Hello there.")).toBeTruthy();
});

it("shows Polishing from the polled job flag and disables the button", async () => {
  const job = makeReaderJob({ origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  render(<Reader jobId={job.id} jobs={[{ ...job, polish_generating: true }]}
    onBack={vi.fn()} onRefresh={vi.fn()} />);
  const button = await screen.findByRole("button", { name: "Polishing…" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toMatch(/Polishing/);
});

it("shows the polished version after success and keeps the original in the picker", async () => {
  const job = makeReaderJob({ origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  vi.mocked(api.polishTranscript).mockResolvedValue(polishedCopy);
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Polish transcript" }));
  const polished = await screen.findByRole("button", { name: "Polished" });
  expect(polished.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Hello there.")).toBeTruthy();
  expect(document.querySelector(".reader-state strong")).toBeNull();   // the pressed button says it
  fireEvent.click(screen.getByRole("button", { name: "Original" }));
  expect(screen.getByText("um hello there")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Original" }).getAttribute("aria-pressed")).toBe("true");
});

it("keeps the original visible and shows the error when polishing fails", async () => {
  const job = makeReaderJob({ origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  vi.mocked(api.polishTranscript).mockRejectedValue(new Error("Ollama is not running"));
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  fireEvent.click(await screen.findByRole("button", { name: "Polish transcript" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Ollama is not running");
  expect(screen.getByText("um hello there")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Polished" })).toBeNull();
});

it("sends one polish request for a double click", async () => {
  const job = makeReaderJob({ origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  vi.mocked(api.polishTranscript).mockClear();
  vi.mocked(api.polishTranscript).mockReturnValue(new Promise(() => {}));
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  const button = await screen.findByRole("button", { name: "Polish transcript" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(api.polishTranscript).toHaveBeenCalledTimes(1);
});

let briefJobs = 0;
async function openBriefTab(brief: Brief | null, overrides: Partial<Job> = {}, props: Record<string, unknown> = {}) {
  // Choices and running requests are kept per recording, so each test gets its own.
  const job = makeReaderJob({ id: `brief-job-${briefJobs += 1}`, ...overrides });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  vi.mocked(api.getBrief).mockResolvedValue(brief);
  render(<><Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} {...props} /><Toasts /></>);
  return job;
}

const sectionsBrief = (): Brief => ({
  ...makeBrief("Standup"), schema: "brief/sections-v1", template: { id: "stand-up", name: "Stand-up" },
  sections: [{ title: "Blockers", items: ["Waiting on infra"] }, { title: "Done", items: ["Shipped it"] }],
});

it("sends the brief language chosen before the first brief", async () => {
  const job = await openBriefTab(null);
  vi.mocked(api.generateBrief).mockResolvedValue(sectionsBrief());
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  const language = await screen.findByLabelText("Language");
  expect((language as HTMLSelectElement).selectedOptions[0].textContent).toBe("Same as the transcript");
  fireEvent.change(language, { target: { value: "de" } });
  expect(api.generateBrief).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Generate brief" }));
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "de");
  expect(await screen.findByText("Stand-up", { selector: ".bf-eyebrow" })).toBeTruthy();
});

it("says that a brief is AI-generated and can contain mistakes", async () => {
  await openBriefTab(null);
  vi.mocked(api.generateBrief).mockResolvedValue(sectionsBrief());
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  fireEvent.click(await screen.findByRole("button", { name: "Generate brief" }));
  expect(await screen.findByText(/AI-generated and can contain mistakes/)).toBeTruthy();
});

it("offers Manage templates and returns with the picker focused on the chosen template", async () => {
  vi.mocked(api.listBriefTemplates).mockResolvedValue({ templates: [
    { id: "protocol", name: "Meeting protocol", prompt: "", builtin: true },
    { id: "retro", name: "Retro", prompt: "", builtin: false },
  ] });
  const manage = vi.fn();
  await openBriefTab(null, {}, { openBrief: true, briefTemplate: "retro", onManageTemplates: manage });
  const picker = await screen.findByLabelText("Template") as HTMLSelectElement;
  await screen.findByRole("option", { name: "Retro" });
  await waitFor(() => expect(document.activeElement).toBe(picker));
  expect(picker.value).toBe("retro");
  expect(api.generateBrief).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Manage templates" }));
  expect(manage).toHaveBeenCalled();
});

it("searches the brief, hiding sections that do not match", async () => {
  await openBriefTab(sectionsBrief());
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  fireEvent.click(await screen.findByRole("button", { name: "Find in brief" }));
  const find = screen.getByRole("searchbox", { name: "Find in brief" });
  fireEvent.change(find, { target: { value: "infra" } });
  expect(screen.getByRole("heading", { name: "Blockers" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: /^Done/ })).toBeNull();   // hidden sections leave the accessibility tree
  expect(screen.queryByText("No matches. Try a different search.")).toBeNull();
  fireEvent.change(find, { target: { value: "zzz" } });
  expect(await screen.findByText("No matches. Try a different search.")).toBeTruthy();
});

it("copies the saved brief text and reports failure clearly", async () => {
  const outputs = [{ name: "meeting.brief.md", label: "Meeting brief", rank: 0, size: 60 }];
  const job = await openBriefTab(sectionsBrief(), { outputs });
  vi.mocked(api.fileText).mockResolvedValue({ text: "# Standup brief" });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  fireEvent.click(await screen.findByRole("button", { name: "Copy brief" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  expect(api.fileText).toHaveBeenCalledWith(job.id, "meeting.brief.md");
  expect(writeText).toHaveBeenCalledWith("# Standup brief");

  writeText.mockRejectedValue(new Error("denied"));
  fireEvent.click(screen.getByRole("button", { name: "Copied" }));
  expect(await screen.findByText(/Could not copy the brief/)).toBeTruthy();
});

it("explains a recording with no speech and offers no Brief or Polish", async () => {
  const job = makeReaderJob({ no_speech: true });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", lines: [], speakers: [] });

  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  expect(await screen.findByText("No speech was detected in this recording. The audio is saved.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /brief/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /polish/i })).toBeNull();
});

it("says why a transcript has no speaker labels while the download is missing", async () => {
  const job = makeReaderJob({ id: "no-labels", status: "done", mode: "transcribe" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", lines: [], speakers: [] });

  const view = render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} speakerPackMissing />);
  expect(await screen.findByText(/Download speaker labels in Settings › Models/)).toBeTruthy();

  view.rerender(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(screen.queryByText(/Download speaker labels in Settings › Models/)).toBeNull();
});

const budgetLines = ["The budget is fine.", "Next topic.", "Budget again."];
const names = ["Ann", "Bob", "Cem"];

function threeSpeakers(texts = names.map((name) => `Line by ${name}`), speakers = names): Transcript {
  return { kind: "diarized", speakers: [...new Set(speakers)], lines: texts.map((text, index) => (
    { start: index * 10, end: index * 10 + 9, speaker: speakers[index], text, index })) };
}

/** Renders job-1; `rerender` stands for the regular job refresh. */
async function openReader(script: Transcript, overrides: Partial<Job> = {}) {
  const job = makeReaderJob({ id: "job-1", origin: "upload", speakers: script.speakers, ...overrides });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue(script);
  const onRefresh = vi.fn();
  const element = (next: Job) => <><Reader jobId="job-1" jobs={[next]} onBack={vi.fn()} onRefresh={onRefresh} /><Toasts /></>;
  const view = render(element(job));
  await screen.findByText(script.lines[0].text);
  return { user: userEvent.setup(), refresh: () => view.rerender(element({ ...job, elapsed: job.elapsed + 1 })) };
}

it("lists every speaker in the filter and shows only the chosen one", async () => {
  const { user } = await openReader(threeSpeakers());
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["All speakers", "Ann", "Bob", "Cem"]);
  await user.click(screen.getByRole("menuitemradio", { name: "Cem" }));
  expect(screen.getByText("Line by Cem")).toBeTruthy();
  expect(screen.queryByText("Line by Ann")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show all" }));
  expect(screen.getByText("Line by Ann")).toBeTruthy();
});

it("opens the filter by keyboard, closes it with Esc or outside, and gives the focus back", async () => {
  const { user } = await openReader(threeSpeakers());
  const button = screen.getByRole("button", { name: "Filter by speaker" });
  button.focus();
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "All speakers" }));
  await user.keyboard("{ArrowDown}{ArrowDown}");
  expect(document.activeElement?.textContent).toBe("Bob");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
  await user.click(button);
  await user.click(document.querySelector(".rt-scrim")!);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("has no speaker controls when there are no labels", async () => {
  await openReader({ kind: "plain", speakers: [], lines: [{ start: 0, end: 1, speaker: null, text: "Plain." }] });
  expect(screen.queryByRole("button", { name: /Filter by speaker/ })).toBeNull();
  expect(screen.queryByText("Click a name to rename it everywhere")).toBeNull();
  // Without the browser's own controls this is the only way to move through the audio.
  expect(screen.getByRole("slider", { name: "Playback position" })).toBeTruthy();
});

it("dims lines that do not match and counts the ones that do", async () => {
  const { user } = await openReader(threeSpeakers(budgetLines));
  await user.click(screen.getByRole("button", { name: "Find in transcript" }));
  await user.type(screen.getByRole("searchbox", { name: "Find in transcript" }), "budget");
  expect(screen.getByText("2 lines match “budget”")).toBeTruthy();
  expect(screen.getByText("Next topic.").closest(".ln")?.classList.contains("is-dim")).toBe(true);
  await user.clear(screen.getByRole("searchbox"));
  await user.type(screen.getByRole("searchbox"), "(");
  expect(screen.getByText("No lines match “(”")).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(document.querySelector(".is-dim")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Find in transcript" }));
});

it("counts matches only among the lines of the chosen speaker", async () => {
  const { user } = await openReader(threeSpeakers(budgetLines));
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Cem" }));
  await user.click(screen.getByRole("button", { name: "Find in transcript" }));
  await user.keyboard("budget");
  expect(screen.getByText("1 line matches “budget”")).toBeTruthy();
});

it("copies every visible line in full, whatever the search says", async () => {
  const { user } = await openReader(threeSpeakers(budgetLines, ["Ann", "Bob", "Ann"]));
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(screen.getByRole("button", { name: "Find in transcript" }));
  await user.keyboard("again");
  await user.click(screen.getByRole("button", { name: "Copy transcript" }));
  expect(writeText).toHaveBeenLastCalledWith("Ann: The budget is fine.\nBob: Next topic.\nAnn: Budget again.");
  expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Ann" }));
  await user.click(screen.getByRole("button", { name: "Copied" }));
  expect(writeText).toHaveBeenLastCalledWith("Ann: The budget is fine.\nAnn: Budget again.");
});

it("saves a rename once, with Enter and then blur", async () => {
  const { user } = await openReader(threeSpeakers());
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Anna", "Bob", "Cem"] });
  await user.click(screen.getAllByTitle("Click to rename")[0]);
  const field = screen.getByRole("textbox", { name: "Speaker name" });
  await user.clear(field);
  await user.type(field, "Anna{Enter}");
  await user.tab();
  expect(api.renameSpeakers).toHaveBeenCalledExactlyOnceWith("job-1", { Ann: "Anna" }, false);
});

it("keeps the filter on a renamed speaker and drops it when the speaker is gone", async () => {
  const { user } = await openReader(threeSpeakers());
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Ann" }));
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Anna", "Bob", "Cem"] });
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers(undefined, ["Anna", "Bob", "Cem"]));
  await user.click(screen.getAllByTitle("Click to rename")[0]);
  await user.keyboard("Anna{Enter}");
  expect(await screen.findByRole("button", { name: "Filter by speaker: Anna" })).toBeTruthy();
  expect(screen.queryByText("Line by Bob")).toBeNull();

  vi.mocked(api.setLineSpeaker).mockResolvedValue({ ok: true, speakers: ["Bob", "Cem"] });
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers(undefined, ["Bob", "Bob", "Cem"]));
  await user.click(screen.getByRole("button", { name: "Change speaker for this line" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Bob" }));
  expect(await screen.findByText("Line by Cem")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Filter by speaker" })).toBeTruthy();
});

it("keeps typed text through a job refresh and does not take the focus after saving", async () => {
  const { user, refresh } = await openReader(threeSpeakers());
  let saved!: (value: { ok: boolean; speakers: string[] }) => void;
  vi.mocked(api.renameSpeakers).mockReturnValue(new Promise((resolve) => { saved = resolve; }));
  await user.click(screen.getAllByTitle("Click to rename")[0]);
  await user.keyboard("Ann");
  refresh();
  await user.keyboard("a");
  expect((screen.getByRole("textbox", { name: "Speaker name" }) as HTMLInputElement).value).toBe("Anna");
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(screen.getAllByTitle("Click to rename")[0]);

  await user.click(screen.getByRole("button", { name: "Find in transcript" }));
  await user.keyboard("li");
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers(undefined, ["Anna", "Bob", "Cem"]));
  saved({ ok: true, speakers: ["Anna", "Bob", "Cem"] });
  await screen.findByRole("button", { name: "Anna" });
  refresh();
  await user.keyboard("ne");
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("line");
});

it("shows why a reset failed and leaves names and colours alone", async () => {
  const { user } = await openReader({ ...threeSpeakers(), speaker_edits: true });
  vi.mocked(api.resetSpeakers).mockRejectedValue(new Error("The disk is full."));
  await user.click(screen.getByRole("button", { name: "Reset speakers" }));
  await user.click(screen.getByRole("button", { name: "Reset" }));
  expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toBe("The disk is full.");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getAllByTitle("Click to rename").map((chip) => [chip.textContent, slotOf(chip)]))
    .toEqual([["Ann", "0"], ["Bob", "1"], ["Cem", "2"]]);
});

it("shows why a line could not be moved", async () => {
  const { user } = await openReader(threeSpeakers());
  vi.mocked(api.setLineSpeaker).mockRejectedValue(new Error("The disk is full."));
  await user.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[0]);
  await user.click(screen.getByRole("menuitemradio", { name: "Bob" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The disk is full.");
  expect(screen.getByText("Line by Ann").closest(".ln")?.querySelector(".who")?.textContent).toBe("Ann");
});

it("moves the focus to the nearest line when a moved line leaves the filter", async () => {
  const { user } = await openReader(threeSpeakers(["One.", "Two.", "Three.", "Four."], ["Ann", "Bob", "Ann", "Ann"]));
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Ann" }));
  vi.mocked(api.setLineSpeaker).mockResolvedValue({ ok: true, speakers: ["Ann", "Bob"] });
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers(["One.", "Two.", "Three.", "Four."], ["Ann", "Bob", "Ann", "Bob"]));
  await user.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[2]);
  await user.click(screen.getByRole("menuitemradio", { name: "Bob" }));
  await waitFor(() => expect(screen.queryByText("Four.")).toBeNull());
  await waitFor(() => expect(document.activeElement?.closest(".ln")?.textContent).toContain("Three."));
  expect(document.activeElement?.className).toBe("who");
});

const polished: Transcript = { ...threeSpeakers(["The budget is fine!", "Next topic.", "Budget, again."]), kind: "polished" };

it("says how many lines polishing changed, and switches to the original", async () => {
  const { user } = await openReader(threeSpeakers(budgetLines));
  vi.spyOn(api, "polishTranscript").mockResolvedValue(polished);
  await user.click(screen.getByRole("button", { name: "Polish transcript" }));
  expect(await screen.findByText(/2 lines changed/)).toBeTruthy();
  expect(document.querySelectorAll(".ln.is-polished").length).toBe(2);
  await user.click(screen.getByRole("button", { name: "Show original" }));
  expect(screen.getByText("The budget is fine.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Show polished" }));
  expect(screen.getByText("The budget is fine!")).toBeTruthy();
});

it("removes the polished version with Undo", async () => {
  const { user } = await openReader(threeSpeakers(budgetLines));
  vi.mocked(api.polishTranscript).mockResolvedValue(polished);
  await user.click(screen.getByRole("button", { name: "Polish transcript" }));
  vi.mocked(api.undoPolish).mockRejectedValueOnce(new Error("Could not remove the polished version."));
  await user.click(await screen.findByRole("button", { name: "Undo" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not remove the polished version.");
  expect(screen.getByText("The budget is fine!")).toBeTruthy();

  vi.mocked(api.undoPolish).mockResolvedValueOnce({ ok: true });
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(await screen.findByText("The budget is fine.")).toBeTruthy();
  expect(api.undoPolish).toHaveBeenLastCalledWith("job-1");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Polished" })).toBeNull();
  expect(screen.getByRole("button", { name: "Polish transcript" })).toBeTruthy();
});

it("says when the transcript changed after polishing", async () => {
  const job = makeReaderJob({ origin: "upload", outputs: [
    { name: "meeting.polished.json", label: "Polished transcript (JSON)", rank: 10, size: 9 }] });
  vi.mocked(api.getJob).mockResolvedValue(job);
  mockPolish(null);
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  expect(await screen.findByText(/transcript changed after it was polished/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Polished" })).toBeNull();
});

it("plays and pauses from the mini player and marks the line being played", async () => {
  const { user } = await openReader(threeSpeakers());
  const audio = document.querySelector("audio")!;
  let paused = true;
  Object.defineProperty(audio, "paused", { get: () => paused });
  vi.spyOn(audio, "play").mockImplementation(async () => { paused = false; fireEvent.play(audio); });
  vi.spyOn(audio, "pause").mockImplementation(() => { paused = true; fireEvent.pause(audio); });
  expect(screen.getByText("Click a time to jump there")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Play" }));
  audio.currentTime = 12;
  fireEvent.timeUpdate(audio);
  expect(screen.getByText("0:12 / 1:30")).toBeTruthy();
  expect(document.querySelector(".ln.is-playing")?.textContent).toContain("Line by Bob");
  await user.click(screen.getByRole("button", { name: "Pause" }));
  expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
});

it("says so when the audio cannot be played", async () => {
  const { user } = await openReader(threeSpeakers());
  vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(new Error("no source"));
  await user.click(screen.getByRole("button", { name: "Play" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The audio could not be played.");
});

it("does not put a late speaker change into the version opened meanwhile", async () => {
  const first = makeReaderJob({ id: "job-1", origin: "upload" });
  const second = makeReaderJob({ id: "job-2", origin: "upload" });
  vi.mocked(api.getJob).mockImplementation(async (id) => (id === "job-1" ? first : second));
  vi.mocked(api.transcript).mockImplementation(async (id) => threeSpeakers(id === "job-1" ? undefined : budgetLines));
  let fail!: (reason: Error) => void;
  vi.mocked(api.renameSpeakers).mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
  const reader = (jobId: string) => <Reader jobId={jobId} jobs={[first, second]} onBack={vi.fn()} onRefresh={vi.fn()} />;
  const view = render(reader("job-1"));
  await screen.findByText("Line by Ann");
  typeNewName("Ann", "Anna");
  view.rerender(reader("job-2"));
  await screen.findByText("Next topic.");
  fail(new Error("Too late."));
  await Promise.resolve();
  await Promise.resolve();
  expect(screen.queryByText("Too late.")).toBeNull();
});

it("shows new names in the polished version at once, without the filtered-out lines", async () => {
  const outputs = [{ name: "meeting.polished.json", label: "Polished transcript (JSON)", rank: 10, size: 9 }];
  const job = makeReaderJob({ id: "job-1", origin: "upload", outputs });
  const version = (speakers: string[], kind: "diarized" | "polished") => ({ ...threeSpeakers(undefined, speakers), kind });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockImplementation(async (_id, which) => version(names, which === "polished" ? "polished" : "diarized"));
  render(<Reader jobId="job-1" jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Polished" }));
  await user.click(screen.getByRole("button", { name: "Filter by speaker" }));
  await user.click(screen.getByRole("menuitemradio", { name: "Ann" }));

  const renamed = ["Anna", "Bob", "Cem"];
  const waiting: (() => void)[] = [];
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: renamed });
  vi.mocked(api.transcript).mockImplementation((_id, which) => which === "polished"
    ? new Promise((resolve) => { waiting.push(() => resolve(version(renamed, "polished"))); })
    : Promise.resolve(version(renamed, "diarized")));
  await user.click(screen.getAllByTitle("Click to rename")[0]);
  await user.keyboard("Anna{Enter}");
  await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText("Line by Bob")).toBeNull();

  waiting.forEach((finish) => finish());
  expect(await screen.findByRole("button", { name: "Filter by speaker: Anna" })).toBeTruthy();
  expect(screen.getByText("Line by Ann").closest(".ln")?.textContent).toContain("Anna");
  expect(screen.queryByText("Line by Bob")).toBeNull();
});

it("keeps the saved names when only the polished copy cannot be loaded, and tries it again", async () => {
  const outputs = [{ name: "meeting.polished.json", label: "Polished transcript (JSON)", rank: 10, size: 9 }];
  const renamed = ["Anna", "Bob", "Cem"];
  const script = (speakers: string[], kind: "diarized" | "polished") => ({ ...threeSpeakers(undefined, speakers), kind });
  const job = makeReaderJob({ id: "job-1", origin: "upload", outputs });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockImplementation(async (_id, which) => script(names, which === "polished" ? "polished" : "diarized"));
  render(<Reader jobId="job-1" jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  await screen.findByRole("button", { name: "Polished" });
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: renamed });
  let polishedTries = 0;
  vi.mocked(api.transcript).mockImplementation(async (_id, which) => {
    if (which !== "polished") return script(renamed, "diarized");
    polishedTries += 1;
    if (polishedTries === 1) throw new Error("Busy.");
    return script(renamed, "polished");
  });
  typeNewName("Ann", "Anna");
  await waitFor(() => expect(screen.getByText("Line by Ann").closest(".ln")?.textContent).toContain("Anna"));
  expect(screen.queryByRole("alert")).toBeNull();
  await waitFor(() => expect(polishedTries).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Polished" }));
  expect(screen.getByText("Line by Ann").closest(".ln")?.textContent).toContain("Anna");
});

it("leaves the focus alone when a line change finishes after another recording was opened", async () => {
  const first = makeReaderJob({ id: "job-1", origin: "upload" });
  const second = makeReaderJob({ id: "job-2", origin: "upload" });
  vi.mocked(api.getJob).mockImplementation(async (id) => (id === "job-1" ? first : second));
  vi.mocked(api.transcript).mockImplementation(async (id) => threeSpeakers(id === "job-1" ? undefined : ["Only line."]));
  let finish!: () => void;
  vi.mocked(api.setLineSpeaker).mockReturnValue(new Promise((resolve) => { finish = () => resolve({ ok: true, speakers: names }); }));
  const onRefresh = vi.fn();
  const reader = (jobId: string) => <Reader jobId={jobId} jobs={[first, second]} onBack={vi.fn()} onRefresh={onRefresh} />;
  const view = render(reader("job-1"));
  const user = userEvent.setup();
  await screen.findByText("Line by Cem");
  await user.click(screen.getAllByRole("button", { name: "Change speaker for this line" })[2]);
  await user.click(screen.getByRole("menuitemradio", { name: "Bob" }));
  view.rerender(reader("job-2"));
  await screen.findByText("Only line.");
  expect(document.activeElement).toBe(document.body);
  finish();
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(document.body);
});

const twoTemplates = [
  { id: "protocol", name: "Meeting protocol", prompt: "", builtin: true },
  { id: "short-summary", name: "Short summary", prompt: "", builtin: true },
];
const withTasks = (overrides: Partial<Brief> = {}): Brief => ({ ...makeBrief("Old summary"), actions: [
  { id: "A1", action: "Send the plan", owner: null, due_date: null, status: "Open" },
  { id: "A2", action: "Book a room", owner: null, due_date: null, status: "Open" }], ...overrides });
const deferred = <T,>() => {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

/** The Brief tab of a recording with this saved brief, two templates and toasts. */
async function openBriefWith(brief: Brief | null, props: Record<string, unknown> = {}, overrides: Partial<Job> = {}) {
  vi.mocked(api.listBriefTemplates).mockResolvedValue({ templates: twoTemplates });
  const job = await openBriefTab(brief, overrides, props);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Brief" }));
  await screen.findByRole("option", { name: "Short summary" });
  return { job, user, template: () => screen.getByRole("combobox", { name: "Template" }) as HTMLSelectElement,
    box: (name: string) => screen.getByRole("checkbox", { name: `Mark done: ${name}` }) };
}

it("rewrites at once when the template changes, and keeps the old brief if that fails", async () => {
  const { user, template, job } = await openBriefWith(makeBrief("Old summary"));
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.selectOptions(template(), "short-summary");
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "short-summary", "auto");
  expect(template().disabled).toBe(true);
  expect(template().value).toBe("short-summary");
  expect((screen.getByRole("combobox", { name: "Language" }) as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByText("Old summary")).toBeTruthy();
  expect(screen.getByText(/Writing the brief/)).toBeTruthy();

  run.reject(new Error("Local AI isn't running. Start Ollama, then try again."));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn’t write the brief");
  expect(alert.textContent).toContain("Local AI isn't running.");
  expect(screen.getByText("Old summary")).toBeTruthy();
  expect(template().value).toBe("protocol");
  expect(template().disabled).toBe(false);

  // Trying again means the template that failed, not the one shown.
  vi.mocked(api.generateBrief).mockResolvedValue({ ...makeBrief("x"), schema: "brief/sections-v1",
    template: { id: "short-summary", name: "Short summary" }, sections: [{ title: "Summary", items: ["New summary"] }] });
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(api.generateBrief).toHaveBeenLastCalledWith(job.id, "short-summary", "auto");
  expect(await screen.findByText("New summary")).toBeTruthy();
  expect(await screen.findByText("Brief rewritten as “Short summary”")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(template().value).toBe("short-summary");
});

it("rewrites at once in another language, and shows the language of a saved brief", async () => {
  const { user, job } = await openBriefWith({ ...makeBrief("Old summary"), language: "de" });
  const language = screen.getByRole("combobox", { name: "Language" }) as HTMLSelectElement;
  expect(language.value).toBe("de");
  vi.mocked(api.generateBrief).mockResolvedValue({ ...makeBrief("New summary"), language: "en" });
  await user.selectOptions(language, "en");
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "en");
  expect(await screen.findByText("New summary")).toBeTruthy();
  expect(language.value).toBe("en");
});

it("does not generate when a template is chosen before the first brief", async () => {
  const { user, template } = await openBriefWith(null);
  await user.selectOptions(template(), "short-summary");
  expect(api.generateBrief).not.toHaveBeenCalled();
  expect(template().value).toBe("short-summary");
});

it("keeps showing the template of a brief whose template was deleted", async () => {
  const { template } = await openBriefWith({ ...sectionsBrief(), template: { id: "gone", name: "Retro" } });
  expect(template().selectedOptions[0].textContent).toBe("Retro (deleted)");
});

it("selects a template picked in Templates without rewriting, until Regenerate", async () => {
  pickBriefTemplate("picked", "short-summary");
  const { user, template, job } = await openBriefWith(makeBrief("Old summary"), { openBrief: true }, { id: "picked" });
  expect(template().value).toBe("short-summary");
  expect(api.generateBrief).not.toHaveBeenCalled();
  vi.mocked(api.generateBrief).mockResolvedValue(makeBrief("New summary"));
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "short-summary", "auto");
});

it("does not offer to write a brief over one that could not be loaded", async () => {
  vi.mocked(api.getBrief).mockResolvedValue(makeBrief("Old summary"));
  await openBriefTab(null);
  vi.mocked(api.getBrief).mockRejectedValue(new Error("Disk busy."));
  fireEvent.click(await screen.findByRole("button", { name: "Brief" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Disk busy.");
  expect(screen.queryByRole("button", { name: "Generate brief" })).toBeNull();
  vi.mocked(api.getBrief).mockResolvedValue(makeBrief("Old summary"));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Old summary")).toBeTruthy();
});

it("finds a running brief again after leaving the tab", async () => {
  const { user, template } = await openBriefWith(makeBrief("Old summary"));
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.selectOptions(template(), "short-summary");
  await user.click(screen.getByRole("button", { name: "Transcript" }));
  await user.click(screen.getByRole("button", { name: "Brief" }));
  expect(await screen.findByText("Old summary")).toBeTruthy();
  expect(screen.getByText(/Writing the brief/)).toBeTruthy();
  expect(template().value).toBe("short-summary");
  const written = { ...makeBrief("New summary"), generated_at: "2026-11-13T11:00:00" };
  vi.mocked(api.getBrief).mockResolvedValue(written);
  run.resolve(written);
  expect(await screen.findByText("New summary")).toBeTruthy();
  expect(screen.queryByText(/Writing the brief/)).toBeNull();
});

it("never shows a brief in another recording, and names the recording if writing failed", async () => {
  const first = makeReaderJob({ id: "first", title: "Budget" });
  const second = makeReaderJob({ id: "second" });
  vi.mocked(api.getJob).mockImplementation(async (id) => (id === "first" ? first : second));
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [{ start: 0, end: 1, speaker: null, text: "Text." }] });
  vi.mocked(api.getBrief).mockImplementation(async (id) => makeBrief(`Brief of ${id}`));
  const runs = [deferred<Brief>(), deferred<Brief>()];
  vi.mocked(api.generateBrief).mockReturnValueOnce(runs[0].promise).mockReturnValueOnce(runs[1].promise);
  const reader = (id: string) => <><Reader jobId={id} jobs={[first, second]} onBack={vi.fn()} onRefresh={vi.fn()} /><Toasts /></>;
  const view = render(reader("first"));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Brief" }));
  await screen.findByText("Brief of first");
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  view.rerender(reader("second"));
  await screen.findByText("Brief of second");
  expect(screen.queryByText(/Writing the brief/)).toBeNull();
  runs[0].resolve(makeBrief("Newer brief of first"));
  await new Promise((done) => setTimeout(done, 10));
  expect(screen.getByText("Brief of second")).toBeTruthy();
  expect(screen.queryByText("Newer brief of first")).toBeNull();

  view.rerender(reader("first"));
  await screen.findByText("Brief of first");
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  view.rerender(reader("second"));
  runs[1].reject(new Error("No memory."));
  expect(await screen.findByText("Couldn’t write the brief for “Budget”. No memory.")).toBeTruthy();
  expect(screen.queryByText("Couldn’t write the brief")).toBeNull();
});

it("ticks at once, saves in order and ends in the last choice", async () => {
  const { user, job, box } = await openBriefWith(withTasks());
  // A server that remembers, and answers only when asked to.
  const done = new Set<string>();
  const waiting: (() => void)[] = [];
  vi.mocked(api.tickBriefTask).mockImplementation((_id, key, on) => new Promise((resolve) => {
    waiting.push(() => { if (on) done.add(key); else done.delete(key); resolve(withTasks({ done: [...done] })); });
  }));
  const state = () => ["Send the plan", "Book a room"].map((name) => box(name).getAttribute("aria-checked"));
  await user.click(box("Send the plan"));
  await user.click(box("Send the plan"));
  await user.click(box("Send the plan"));
  await user.click(box("Book a room"));
  expect(state()).toEqual(["true", "true"]);
  for (let n = 1; n <= 4; n += 1) {
    await waitFor(() => expect(waiting.length).toBe(n));   // one at a time
    waiting[n - 1]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state()).toEqual(["true", "true"]);
  }
  expect([...done].sort()).toEqual(["actions:0", "actions:1"]);
  expect(vi.mocked(api.tickBriefTask).mock.calls[0]).toEqual([job.id, "actions:0", true, "2026-11-13T10:00:00"]);
});

it("takes a tick back that could not be saved", async () => {
  const { user, box } = await openBriefWith(withTasks());
  vi.mocked(api.tickBriefTask).mockRejectedValue(new Error("Disk full."));
  await user.click(box("Send the plan"));
  expect(await screen.findByText("The tick could not be saved. Try again.")).toBeTruthy();
  expect(box("Send the plan").getAttribute("aria-checked")).toBe("false");
});

it("shows the newer brief when a tick was for a rewritten one", async () => {
  const { user, box } = await openBriefWith(withTasks());
  vi.mocked(api.getBrief).mockResolvedValue(withTasks({ generated_at: "2026-11-13T12:00:00", summary: ["Newer summary"] }));
  vi.mocked(api.tickBriefTask).mockRejectedValue(new Error("This brief was rewritten. Reload it to tick tasks."));
  await user.click(box("Send the plan"));
  expect(await screen.findByText("Newer summary")).toBeTruthy();
  expect(screen.getByText(/rewritten in the meantime. The newer one is shown/)).toBeTruthy();
  expect(box("Send the plan").getAttribute("aria-checked")).toBe("false");
});

it("waits for a tick still being saved before reading the brief again", async () => {
  const { user, box } = await openBriefWith(withTasks());
  const saving = deferred<Brief>();
  vi.mocked(api.tickBriefTask).mockReturnValue(saving.promise);
  await user.click(box("Send the plan"));
  await user.click(screen.getByRole("button", { name: "Transcript" }));
  await user.click(screen.getByRole("button", { name: "Brief" }));
  expect(api.getBrief).toHaveBeenCalledTimes(1);
  vi.mocked(api.getBrief).mockResolvedValue(withTasks({ done: ["actions:0"] }));
  saving.resolve(withTasks({ done: ["actions:0"] }));
  await waitFor(() => expect(box("Send the plan").getAttribute("aria-checked")).toBe("true"));
});

it("cannot tick while the brief is being rewritten", async () => {
  const { user, box } = await openBriefWith(withTasks());
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  expect((box("Send the plan") as HTMLButtonElement).disabled).toBe(true);
  run.resolve(withTasks({ generated_at: "2026-11-13T12:00:00" }));
  await waitFor(() => expect((box("Send the plan") as HTMLButtonElement).disabled).toBe(false));
});

const visitTranscript = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Transcript" }));
  await user.click(screen.getByRole("button", { name: "Brief" }));
  await screen.findByRole("option", { name: "Short summary" });
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

it("keeps template and language chosen before the first brief, and focuses the picker only once", async () => {
  pickBriefTemplate("chosen", "short-summary");
  const { user, template, job } = await openBriefWith(null, { openBrief: true }, { id: "chosen" });
  expect(template().value).toBe("short-summary");
  await user.selectOptions(template(), "protocol");
  await user.selectOptions(screen.getByRole("combobox", { name: "Language" }), "de");
  await visitTranscript(user);
  expect(template().value).toBe("protocol");
  expect(document.activeElement).not.toBe(template());
  vi.mocked(api.generateBrief).mockResolvedValue({ ...makeBrief("New summary"), language: "de" });
  await user.click(screen.getByRole("button", { name: "Generate brief" }));
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "de");
});

it("keeps the choice when the first brief fails", async () => {
  const { user, template } = await openBriefWith(null);
  await user.selectOptions(template(), "short-summary");
  vi.mocked(api.generateBrief).mockRejectedValue(new Error("No memory."));
  await user.click(screen.getByRole("button", { name: "Generate brief" }));
  await screen.findByText("No memory.");
  await visitTranscript(user);
  expect(template().value).toBe("short-summary");
});

it("returns to the old brief's template when a rewrite fails before that brief has loaded again", async () => {
  const { user, template, job } = await openBriefWith(makeBrief("Old summary"));
  const run = deferred<Brief>();
  const loading = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.selectOptions(template(), "short-summary");
  vi.mocked(api.getBrief).mockReturnValue(loading.promise);
  await user.click(screen.getByRole("button", { name: "Transcript" }));
  await user.click(screen.getByRole("button", { name: "Brief" }));
  run.reject(new Error("No memory."));
  await settled();
  loading.resolve(makeBrief("Old summary"));
  expect(await screen.findByText("Old summary")).toBeTruthy();
  expect(template().value).toBe("protocol");
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(api.generateBrief).toHaveBeenLastCalledWith(job.id, "short-summary", "auto");
});

it("says once that ticks were for a rewritten brief", async () => {
  const { user, box } = await openBriefWith(withTasks());
  const newer = withTasks({ generated_at: "2026-11-13T12:00:00", summary: ["Newer summary"] });
  const ticks = [deferred<Brief>(), deferred<Brief>()];
  vi.mocked(api.tickBriefTask).mockReturnValueOnce(ticks[0].promise).mockReturnValueOnce(ticks[1].promise);
  await user.click(box("Send the plan"));
  await user.click(box("Book a room"));
  vi.mocked(api.getBrief).mockResolvedValue(newer);
  ticks[0].reject(new Error("Rewritten."));
  await screen.findByText(/rewritten in the meantime/);
  act(() => toast("Something else"));
  ticks[1].reject(new Error("Rewritten."));
  await act(settled);
  expect(screen.getByText("Something else")).toBeTruthy();
  expect(screen.queryByText(/rewritten in the meantime/)).toBeNull();
});

it("names the recording when a tick fails after its tab was left", async () => {
  const { user, box } = await openBriefWith(withTasks(), {}, { title: "Budget" });
  const ticks = [deferred<Brief>(), deferred<Brief>()];
  vi.mocked(api.tickBriefTask).mockReturnValueOnce(ticks[0].promise).mockReturnValueOnce(ticks[1].promise);
  await user.click(box("Send the plan"));
  await user.click(box("Book a room"));
  await user.click(screen.getByRole("button", { name: "Transcript" }));
  ticks[0].reject(new Error("Disk full."));
  expect(await screen.findByText("A tick in the brief for “Budget” could not be saved.")).toBeTruthy();
  vi.mocked(api.getBrief).mockResolvedValue(withTasks({ generated_at: "2026-11-13T12:00:00" }));
  ticks[1].reject(new Error("Rewritten."));
  expect(await screen.findByText("The brief for “Budget” was rewritten in the meantime. Your last ticks were not saved.")).toBeTruthy();
  expect(screen.queryByText(/newer one is shown/)).toBeNull();
});

it("shows that a brief is out of date when a speaker was renamed while it was written", async () => {
  const user = userEvent.setup();
  vi.mocked(api.getBrief).mockResolvedValue(makeBrief("Old summary"));
  const job = makeReaderJob({ id: "renamed-meanwhile", origin: "upload" });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers());
  vi.mocked(api.renameSpeakers).mockResolvedValue({ ok: true, speakers: ["Anna", "Bob", "Cem"] });
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "Brief" }));
  await screen.findByText("Old summary");
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.click(screen.getByRole("button", { name: "Regenerate" }));
  vi.mocked(api.transcript).mockResolvedValue(threeSpeakers(undefined, ["Anna", "Bob", "Cem"]));
  typeNewName("Ann", "Anna");
  await screen.findByRole("button", { name: "Anna" });
  expect(await screen.findByText("Old summary")).toBeTruthy();
  expect(screen.getByText(/Writing the brief/)).toBeTruthy();
  const written = { ...makeBrief("New summary"), generated_at: "2026-11-13T11:00:00" };
  vi.mocked(api.getBrief).mockResolvedValue({ ...written, source_status: "stale" });
  run.resolve({ ...written, source_status: undefined });   // the answer itself does not know
  expect(await screen.findByText("New summary")).toBeTruthy();
  expect(screen.getByText(/uses an older transcript/)).toBeTruthy();
  expect(api.generateBrief).toHaveBeenCalledTimes(1);
});

it("gives the focus back to the control that started a rewrite", async () => {
  const { user, template } = await openBriefWith(makeBrief("Old summary"));
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  const regenerate = screen.getByRole("button", { name: "Regenerate" });
  await user.click(regenerate);
  // A browser drops the focus of a button that is switched off; jsdom does not.
  const play = screen.getByRole("button", { name: "Play" });
  play.focus();
  play.blur();
  expect(document.activeElement).toBe(document.body);
  run.resolve(makeBrief("New summary"));
  await screen.findByText("New summary");
  await waitFor(() => expect(document.activeElement).toBe(regenerate));

  // Not when the user has moved on.
  const second = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(second.promise);
  await user.selectOptions(template(), "short-summary");
  play.focus();
  second.resolve(makeBrief("Third summary"));
  await screen.findByText("Third summary");
  await waitFor(() => expect(template().disabled).toBe(false));
  expect(document.activeElement).toBe(play);
});

it("shows grey bars while the first brief is written", async () => {
  const { user } = await openBriefWith(null);
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  await user.click(screen.getByRole("button", { name: "Generate brief" }));
  expect(document.querySelector(".bf-skel")?.getAttribute("aria-busy")).toBe("true");
  expect(screen.getByText(/Writing the brief/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Generate brief" })).toBeNull();
  run.resolve(makeBrief("New summary"));
  expect(await screen.findByText("New summary")).toBeTruthy();
  expect(document.querySelector(".bf-skel")).toBeNull();
});

/** Generates and checks that the request is for the template the selector shows. */
async function expectSentAsShown(shown: string, button: string) {
  const select = screen.getByRole("combobox", { name: "Template" }) as HTMLSelectElement;
  expect(select.selectedOptions[0].textContent).toBe(shown);
  const id = select.value;
  vi.mocked(api.generateBrief).mockResolvedValue(makeBrief("New summary"));
  await userEvent.setup().click(screen.getByRole("button", { name: button }));
  expect(vi.mocked(api.generateBrief).mock.calls[0][1]).toBe(id);
  await screen.findByText("New summary");
}

it("ignores a template that was deleted after it was chosen for the first brief", async () => {
  pickBriefTemplate("chosen-deleted", "gone");
  await openBriefWith(null, { briefTemplate: "short-summary" }, { id: "chosen-deleted" });
  await expectSentAsShown("Short summary", "Generate brief");
});

it("ignores a deleted template picked for a recording that has a brief", async () => {
  pickBriefTemplate("picked-deleted", "gone");
  await openBriefWith(makeBrief("Old summary"), {}, { id: "picked-deleted" });
  await expectSentAsShown("Meeting protocol", "Regenerate");
});

it("ignores a deleted default template, also after a language was chosen", async () => {
  const { user, job } = await openBriefWith(null, { briefTemplate: "gone" });
  await user.selectOptions(screen.getByRole("combobox", { name: "Language" }), "de");
  await expectSentAsShown("Meeting protocol", "Generate brief");
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "de");
});

it("keeps a chosen template when the language is chosen before the templates have loaded", async () => {
  pickBriefTemplate("slow-templates", "short-summary");
  const list = deferred<{ templates: typeof twoTemplates }>();
  vi.mocked(api.listBriefTemplates).mockReturnValue(list.promise);
  await openBriefTab(null, { id: "slow-templates" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Brief" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Language" }), "de");
  list.resolve({ templates: twoTemplates });
  await screen.findByRole("option", { name: "Short summary" });
  await expectSentAsShown("Short summary", "Generate brief");
});

it("tries again with the template that failed while the templates have not loaded", async () => {
  const run = deferred<Brief>();
  vi.mocked(api.generateBrief).mockReturnValue(run.promise);
  const { user, template, job } = await openBriefWith(null, {}, { id: "retry-without-templates" });
  await user.selectOptions(template(), "short-summary");
  await user.click(screen.getByRole("button", { name: "Generate brief" }));
  cleanup();
  vi.mocked(api.listBriefTemplates).mockRejectedValue(new Error("Offline."));
  await openBriefTab(null, { id: job.id });
  await user.click(await screen.findByRole("button", { name: "Brief" }));
  run.reject(new Error("No model."));
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(api.generateBrief).toHaveBeenCalledTimes(2);
  expect(api.generateBrief).toHaveBeenLastCalledWith(job.id, "short-summary", "auto");
});

it("asks for another template when the brief's own was deleted", async () => {
  const { user, template, job } = await openBriefWith({ ...sectionsBrief(), template: { id: "gone", name: "Retro" } });
  expect(template().selectedOptions[0].textContent).toBe("Retro (deleted)");
  expect(screen.getByText("The template “Retro” was deleted. Choose another one to rewrite this brief.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Regenerate" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("combobox", { name: "Language" })).toHaveProperty("disabled", true);
  vi.mocked(api.generateBrief).mockResolvedValue(makeBrief("New summary"));
  await user.selectOptions(template(), "protocol");
  expect(api.generateBrief).toHaveBeenCalledWith(job.id, "protocol", "auto");
  await screen.findByText("New summary");
  expect(screen.queryByText(/was deleted/)).toBeNull();
  expect(screen.getByRole("button", { name: "Regenerate" })).toHaveProperty("disabled", false);
});

it("labels the brief download with the size from Ollama's site", async () => {
  vi.mocked(api.checkLocalModel).mockResolvedValue({ size_bytes: 9_461_576_343 } as never);
  await openMissingModelBrief({ ...readyInstall, state: "idle", model: null });
  expect(await screen.findByRole("button", { name: "Download (9.5 GB)" })).toBeTruthy();
  expect(api.checkLocalModel).toHaveBeenCalledWith("gemma4:e4b");
});

it("greys out Polish while the model is missing", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [
    { start: 0, end: 1, speaker: null, text: "Transcript text." },
  ] });
  render(<Reader jobId={job.id} jobs={[job]} missingModel={{ size: null, onInstalled: vi.fn() }} onBack={vi.fn()} onRefresh={vi.fn()} />);
  const button = await screen.findByRole("button", { name: "Polish transcript" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(button.getAttribute("title")).toBe("Polishing needs the local AI model. Download it in Settings › Models.");
  fireEvent.click(button);
  expect(api.polishTranscript).not.toHaveBeenCalled();
});

it("says calmly that only the microphone was recorded, apart from real gaps", async () => {
  const neverStarted = { source_id: "system", reason: "source_failure", timestamp_s: 0, message: "macOS hasn’t allowed it." };
  const missing = { source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 61, to_timestamp_s: 62 };
  const open = (gaps: object[]) => {
    const job = makeReaderJob({ capture: { gaps } as Job["capture"] });
    vi.mocked(api.getJob).mockResolvedValue(job);
    vi.mocked(api.transcript).mockResolvedValue({ kind: "plain", speakers: [], lines: [] });
    render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);
  };
  open([neverStarted]);
  expect((await screen.findByText(/^Only your microphone was recorded\./)).getAttribute("role")).toBe("status");
  expect(screen.queryByRole("alert", { name: "Recording gaps" })).toBeNull();
  cleanup();

  open([neverStarted, missing]);
  const gaps = await screen.findByRole("alert", { name: "Recording gaps" });
  expect(within(gaps).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Microphone: nothing was recorded from 1:01 to 1:02"]);
  expect(screen.getByText(/^Only your microphone was recorded\./)).toBeTruthy();
});

const plainLines = { kind: "plain" as const, speakers: [], lines: [{ start: 0, end: 1, speaker: null, text: "Text." }] };

it("adds no row for a plain finished transcript, and keeps its buttons in the toolbar of the Transcript tab", async () => {
  const job = makeReaderJob({ retryable: true });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue(plainLines);
  vi.mocked(api.getBrief).mockResolvedValue(null as never);
  const view = render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} speakerPackReady />);

  const toolbar = await screen.findByRole("group", { name: "Transcript tools" });
  expect(view.container.querySelector(".reader-state")).toBeNull();
  const buttons = () => within(toolbar).getAllByRole("button").map((button) => button.textContent);
  expect(buttons()).toEqual(["Transcript", "Brief", "Transcribe again", "Add speaker labels", "Open in Finder"]);
  fireEvent.click(screen.getByRole("button", { name: "Brief" }));
  expect(buttons()).toEqual(["Transcript", "Brief", "Open in Finder"]);
  expect(view.container.querySelector(".reader-state")).toBeNull();
});

it("shows the toolbar for a recording without speech, so it can be transcribed again", async () => {
  const job = makeReaderJob({ retryable: true, no_speech: true });
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue({ kind: "none", speakers: [], lines: [] });
  vi.mocked(api.getBrief).mockResolvedValue(null as never);
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} />);

  const toolbar = await screen.findByRole("group", { name: "Transcript tools" });
  expect(within(toolbar).getByRole("button", { name: "Transcribe again" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Brief" }));
  // The way back to the transcript stays.
  expect(screen.getByRole("button", { name: "Transcript" })).toBeTruthy();
});

it("offers Open Models beside the note about missing speaker labels", async () => {
  const job = makeReaderJob();
  vi.mocked(api.getJob).mockResolvedValue(job);
  vi.mocked(api.transcript).mockResolvedValue(plainLines);
  const onOpenModels = vi.fn();
  render(<Reader jobId={job.id} jobs={[job]} onBack={vi.fn()} onRefresh={vi.fn()} speakerPackMissing onOpenModels={onOpenModels} />);

  fireEvent.click(await screen.findByRole("button", { name: "Open Models" }));
  expect(onOpenModels).toHaveBeenCalledOnce();
});
