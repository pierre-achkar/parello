import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictationHistoryItem } from "../dictation/types";
import type { Insights, Job } from "../types";
import { greeting, Home } from "./Home";

vi.mock("../api", () => ({
  api: {
    getDictationPreferences: vi.fn(),
    listDictationHistory: vi.fn(),
    insights: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function meeting(overrides: Partial<Job> = {}): Job {
  return {
    id: "meeting-1", filename: "sync.wav", title: "Product sync", mode: "transcribe",
    language: "en", detected_language: "English", transcript_language: null, num_speakers: null, status: "done",
    stage: "done", stage_label: "Finished", indeterminate: false, error: null,
    duration: 2520, speakers: [], created_at: Date.now() / 1000, elapsed: 1, eta: null,
    progress: 1, outputs: [], cancellable: false, retryable: false, retry_of: null,
    brief_generating: false, origin: "live", asr_backend: null, asr_model: null,
    diarization_model: null, live_backend: "local", live_model: "local-model",
    ...overrides,
  };
}

function dictation(overrides: Partial<DictationHistoryItem> = {}): DictationHistoryItem {
  return {
    id: "dictation-1", session_id: "session-1", created_at: new Date().toISOString(),
    raw_text: "Send the notes", final_text: "Send the meeting notes before lunch.",
    language: "en", backend: "local", model_id: "local-model", duration_s: 9,
    timing_ms: {}, cleanup_status: "completed", cleanup_model: null, cleanup_warning: null,
    paste_status: "verified", paste_reason: null, paste_at: null,
    ...overrides,
  };
}

const insightsData: Insights = {
  total_hours: 2, jobs_done: 1, jobs_transcript_only: 1, jobs_with_speakers: 0, avg_speed: 5,
  origin: { live: 1, upload: 0 }, daily: [], streak: { current: 3, longest: 5 },
  week: { dictation_words: 1200, dictation_seconds: 480, wpm: 150, transcribed_hours: 2.5, meetings: 2, imports: 1 },
  daily14: Array.from({ length: 14 }, (_, i) => ({
    date: `2026-11-${String(10 + i).padStart(2, "0")}`, dictation_words: i * 10, transcribed_minutes: i % 3 ? 20 : 0,
  })),
};

function renderHome({
  jobs = [meeting()], insights = insightsData, jobLoading = false, jobError = null as string | null,
  speechReady = false,
} = {}) {
  vi.mocked(api.getDictationPreferences).mockResolvedValue({
    version: 1, setup_version: 1, setup_skipped: false, history_enabled: true,
    audio_retention: "never", language: "auto", stt_profile: "accurate",
    cleanup_enabled: true, local_model: "local-model",
  });
  if (!vi.mocked(api.listDictationHistory).getMockImplementation()) {
    vi.mocked(api.listDictationHistory).mockResolvedValue({ items: [dictation()], next_cursor: null, total: 0 });
  }
  vi.mocked(api.insights).mockResolvedValue(insights);
  const props = {
    jobs,
    jobsLoading: jobLoading,
    jobsError: jobError,
    speechReady,
    onFinishSetup: vi.fn(),
    onOpenJob: vi.fn(),
    onOpenDictation: vi.fn(),
    onOpenTranscribe: vi.fn(),
    onRetryJobs: vi.fn(),
  };
  return { ...render(<Home {...props} />), props };
}

it("shows weekly stats and groups recordings, imports and dictations by local date", async () => {
  const user = userEvent.setup();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(12, 0, 0, 0);
  const { props } = renderHome({ jobs: [meeting(), meeting({
    id: "import-1", title: "Field notes", origin: "upload", created_at: yesterday.getTime() / 1000,
  })] });

  expect(await screen.findByText("1,200")).toBeTruthy();
  expect(screen.getByText("150 wpm")).toBeTruthy();
  expect(screen.getByText("2.5 h")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "This week" })).toBeTruthy();
  const recent = screen.getByRole("region", { name: "Recent activity" });
  const today = within(recent).getByRole("group", { name: "Today" });
  expect(within(today).getByRole("button", { name: /Product sync.*Live recording/ })).toBeTruthy();
  expect(within(today).getByRole("button", { name: /Send the meeting notes before lunch/ })).toBeTruthy();
  expect(within(within(recent).getByRole("group", { name: "Yesterday" }))
    .getByRole("button", { name: /Field notes.*Imported audio/ })).toBeTruthy();
  expect(screen.queryByRole("searchbox")).toBeNull();

  await user.click(screen.getByRole("button", { name: /Product sync/ }));
  expect(props.onOpenJob).toHaveBeenCalledWith("meeting-1");
  expect(today.className).toBe("home-day home-day--today");

  const row = screen.getByRole("button", { name: /Send the meeting notes before lunch/ });
  await user.click(row);
  const sheet = screen.getByRole("dialog", { name: "Dictation" });
  await user.click(within(sheet).getByRole("button", { name: "Copy" }));
  expect(await navigator.clipboard.readText()).toBe("Send the meeting notes before lunch.");
  expect(within(sheet).getByRole("button", { name: "Copied" })).toBeTruthy();
  await user.click(within(sheet).getByRole("button", { name: "Open in Dictation history" }));
  expect(props.onOpenDictation).toHaveBeenCalledOnce();
});

it("copies the typed text of a dictation that was not cleaned", async () => {
  const user = userEvent.setup();
  vi.mocked(api.listDictationHistory).mockResolvedValue({ items: [{ ...dictation(), cleanup_status: "skipped",
    raw_text: "my address", final_text: "12 Long Street" }], next_cursor: null, total: 1 });
  renderHome({ jobs: [] });
  await user.click(await screen.findByRole("button", { name: /12 Long Street/ }));
  const sheet = screen.getByRole("dialog", { name: "Dictation" });
  expect(within(sheet).getByText("12 Long Street")).toBeTruthy();
  await user.click(within(sheet).getByRole("button", { name: "Copy" }));
  expect(await navigator.clipboard.readText()).toBe("12 Long Street");
});

it.each([[4, "Good evening!"], [5, "Good morning!"], [12, "Good afternoon!"], [18, "Good evening!"]])("greets at %i:00", (hour, text) => {
  expect(greeting(hour, "")).toBe(text);
});

it("greets by name", () => expect(greeting(9, "Ada")).toBe("Good morning, Ada!"));

it("shows honest empty states", async () => {
  vi.mocked(api.listDictationHistory).mockResolvedValue({ items: [], next_cursor: null, total: 0 });
  renderHome({
    jobs: [],
    insights: {
      ...insightsData, streak: { current: 0, longest: 0 },
      week: { dictation_words: 0, dictation_seconds: 0, wpm: null, transcribed_hours: 0, meetings: 0, imports: 0 },
      daily14: insightsData.daily14.map((d) => ({ ...d, dictation_words: 0, transcribed_minutes: 0 })),
    },
  });
  expect(await screen.findByText("No recent activity yet.")).toBeTruthy();
});

it("offers a first recording and a first dictation while there is nothing yet", async () => {
  const user = userEvent.setup();
  vi.mocked(api.listDictationHistory).mockResolvedValue({ items: [], next_cursor: null, total: 0 });
  const { props } = renderHome({ jobs: [], speechReady: true });
  expect(await screen.findByText("No recent activity yet.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Record a meeting" }));
  expect(props.onOpenTranscribe).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Try dictation" }));
  expect(props.onOpenDictation).toHaveBeenCalledOnce();
});

it.each([
  ["the speech model is not ready", { speechReady: false }, []],
  ["there is a finished recording", { jobs: [meeting()] }, []],
  ["a recording is still running", { jobs: [meeting({ status: "running" })] }, []],
  ["there is a dictation", {}, [dictation()]],
  ["the recordings could not be loaded", { jobError: "Jobs failed." }, []],
  ["activity is still loading", { jobLoading: true }, []],
])("does not offer them when %s", async (_case, options, items) => {
  vi.mocked(api.listDictationHistory).mockResolvedValue({ items, next_cursor: null, total: items.length });
  renderHome({ jobs: [], speechReady: true, ...options });
  await screen.findByText("1,200");   // the page has settled
  if (!("jobLoading" in options)) {
    await waitFor(() => expect(screen.queryByRole("status", { name: /loading recent activity/i })).toBeNull());
  }
  expect(screen.queryByRole("button", { name: "Record a meeting" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Try dictation" })).toBeNull();
});

it("keeps the buttons and the keyboard focus while the list reloads", async () => {
  vi.useFakeTimers();
  vi.mocked(api.listDictationHistory)
    .mockReturnValue(new Promise(() => {}))
    .mockResolvedValueOnce({ items: [], next_cursor: null, total: 0 });
  renderHome({ jobs: [], speechReady: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const record = screen.getByRole("button", { name: "Record a meeting" });
  record.focus();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(api.listDictationHistory).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(record);
});

it("leaves recording and file picking to Transcribe", async () => {
  const { container } = renderHome();
  await screen.findByText("1,200");
  expect(screen.queryAllByRole("button", { name: /Start recording|Choose file/ })).toHaveLength(0);
  expect(container.querySelector('input[type="file"]')).toBeNull();
});

it("shows the loading state, then an error with retry", async () => {
  vi.mocked(api.getDictationPreferences).mockResolvedValue({
    version: 1, setup_version: 1, setup_skipped: false, history_enabled: true,
    audio_retention: "never", language: "auto", stt_profile: "accurate",
    cleanup_enabled: true, local_model: "local-model",
  });
  vi.mocked(api.listDictationHistory).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.insights).mockReturnValue(new Promise(() => {}));
  renderHome({ jobs: [], jobLoading: true });

  expect(screen.getByRole("status", { name: /loading recent activity/i })).toBeTruthy();
  cleanup();
  const view = renderHome({ jobError: "Jobs failed." });
  expect((await screen.findByRole("alert")).textContent).toContain("Jobs failed.");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(view.props.onRetryJobs).toHaveBeenCalledOnce();
});

it("shows the setup note only when given one", () => {
  vi.mocked(api.listDictationHistory).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.insights).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.getDictationPreferences).mockReturnValue(new Promise(() => {}));
  const props = { jobs: [], jobsLoading: false, jobsError: null, setupStatus: "Downloading…",
    onFinishSetup: vi.fn(), onOpenJob: vi.fn(), onOpenDictation: vi.fn(), onOpenTranscribe: vi.fn(), onRetryJobs: vi.fn() };
  const view = render(<Home {...props} />);
  expect(screen.queryByText("Keep it open.")).toBeNull();
  view.rerender(<Home {...props} setupNote="Keep it open." />);
  expect(screen.getByText("Keep it open.")).toBeTruthy();
});
