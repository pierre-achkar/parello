import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import App from "../App";
import { api } from "../api";
import { overview } from "../components/modelsFixture";
import type { Capabilities, DictationCapabilities, Settings } from "../types";
import type { DictationHistoryItem, DictationHistoryPage } from "../dictation/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

function prepareApp() {
  window.history.replaceState(null, "", "/?view=dictation");
  vi.spyOn(api, "capabilities").mockResolvedValue({
    version: "fixture",
    asr_backend: null,
    asr_error: null,
    asr_model: null,
    asr_cached: false,
    diarization_available: false,
    diarization_error: null,
    diarization_model: "",
    diarization_cached: false,
    languages: [],
    audio_extensions: [],
    live: { available: false, error: null, backend: null, model: "", cached: false },
    dictation_stt: { profiles: [] },
    llm: {
      local: { available: false, model: "", context_length: null, error: null },
    },
  } satisfies Capabilities);
  vi.spyOn(api, "getSettings").mockResolvedValue({
    mode: "transcribe",
    language: "auto",
    num_speakers: null,
    min_speakers: null,
    max_speakers: null,
    speaker_names: "",
    initial_prompt: "",
    timestamps: false,
    llm_local_model: "qwen3.5:4b",
    recording_reminder: true, recording_indicator: true, meeting_suggestion: true, quiet_stop: "stop", audio_retention: "keep", brief_template: "protocol", brief_language: "auto", display_name: "",
  } satisfies Settings);
  vi.spyOn(api, "listDictionary").mockResolvedValue([]);
  vi.spyOn(api, "listJobs").mockResolvedValue([]);
  vi.spyOn(api, "listDictationHistory").mockResolvedValue({ items: [], next_cursor: null });
  vi.spyOn(api, "getDictationPreferences").mockResolvedValue({
    version: 1,
    setup_version: 1,
    setup_skipped: false,
    history_enabled: true,
    audio_retention: "never",
    language: "auto",
    stt_profile: "accurate",
    cleanup_enabled: true,
    local_model: "qwen3.5:4b",
  });
  vi.spyOn(api, "dictationCapabilities").mockResolvedValue(readyCapabilities());
  const models = overview();
  for (const role of models.roles) { role.ready = true; for (const option of role.options) option.ready = true; }
  vi.spyOn(api, "getModels").mockResolvedValue(models);
}

function readyCapabilities(): DictationCapabilities {
  return {
    stt: {
      status: "ready", backend: "parakeet", model: "parakeet-local", cached: true, profile: "accurate",
      language: "auto", language_compatible: true, partials: false, error: null,
    },
    cleanup: {
      status: "ready", model: "qwen3.5:4b", size_bytes: null, context_length: null, error: null,
      latency_profile: null, memory_profile: null,
    },
  };
}

function dictation(overrides: Partial<DictationHistoryItem> = {}): DictationHistoryItem {
  return {
    id: "history-1",
    session_id: "00000000-0000-4000-8000-000000000001",
    created_at: "2026-10-20T10:10:00Z",
    raw_text: "we ship 42 things",
    final_text: "We ship 42 things.",
    language: "en",
    backend: "parakeet",
    model_id: "local-stt",
    duration_s: 72,
    timing_ms: { transcription: 410, cleanup: 90, total: 500 },
    cleanup_status: "completed",
    cleanup_model: "qwen3.5:4b",
    cleanup_warning: null,
    paste_status: "verified",
    paste_reason: "insertedVerified",
    paste_at: "2026-10-20T10:10:02Z",
    ...overrides,
  };
}

it("opens Dictation when explicitly routed", async () => {
  prepareApp();
  render(<App />);

  expect(await screen.findByRole("heading", { name: "Dictation" })).toBeTruthy();
  expect(screen.getByText("Speak into any app. Audio is never kept.")).toBeTruthy();
  expect(await screen.findByText("Nothing here yet")).toBeTruthy();
  expect(await screen.findByText("Ready")).toBeTruthy();
  expect(screen.getByText("Accurate profile · Cleanup on")).toBeTruthy();
  expect(screen.getByText("Hold to talk. Double-press for hands-free.")).toBeTruthy();
  expect(screen.queryByText("Dictation key")).toBeNull();
  expect(screen.queryByRole("button", { name: "Try It" })).toBeNull();
  expect(screen.queryByRole("button", { name: /record/i })).toBeNull();
});

it("keeps Settings and Privacy available when dictation preferences cannot be read", async () => {
  prepareApp();
  vi.mocked(api.getDictationPreferences).mockRejectedValue(new Error("Dictation settings are temporarily unavailable."));
  vi.spyOn(api, "dictationCapabilities").mockRejectedValue(new Error("Model status is temporarily unavailable."));
  window.history.replaceState(null, "", "/?view=settings");
  render(<App />);

  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Privacy" }));
  expect(await screen.findByText("Dictation settings are temporarily unavailable.")).toBeTruthy();
  expect(within(dialog).getByRole("combobox", { name: "Recording audio" })).toBeTruthy();
});

it("explains when history saving is disabled", async () => {
  prepareApp();
  vi.mocked(api.getDictationPreferences).mockResolvedValue({
    version: 1,
    setup_version: 1,
    setup_skipped: false,
    history_enabled: false,
    audio_retention: "never",
    language: "auto",
    stt_profile: "accurate",
    cleanup_enabled: true,
    local_model: "qwen3.5:4b",
  });
  render(<App />);

  expect(await screen.findByText(/Dictation history is turned off in settings/)).toBeTruthy();
});

it("shows a retryable error when local history cannot be read", async () => {
  prepareApp();
  vi.mocked(api.listDictationHistory).mockRejectedValue(new Error("Local history is unavailable."));
  render(<App />);

  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("Local history is unavailable.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("announces the initial history loading state", async () => {
  prepareApp();
  let resolvePage!: (page: DictationHistoryPage) => void;
  const pending = new Promise<DictationHistoryPage>((resolve) => { resolvePage = resolve; });
  vi.mocked(api.listDictationHistory).mockReturnValue(pending);
  render(<App />);

  expect(screen.getByRole("status", { name: "Loading dictations" })).toBeTruthy();
  await act(async () => { resolvePage({ items: [], next_cursor: null }); });
  expect(await screen.findByText("Nothing here yet")).toBeTruthy();
});

it("says why dictation is not ready instead of showing Ready", async () => {
  prepareApp();
  vi.mocked(api.dictationCapabilities).mockResolvedValue({
    ...readyCapabilities(),
    stt: { ...readyCapabilities().stt, status: "unavailable", error: "No compatible speech model is installed." },
  });
  render(<App />);

  expect(await screen.findByText("Not ready")).toBeTruthy();
  expect(screen.getByText("No compatible speech model is installed.")).toBeTruthy();
  expect(screen.queryByText("Ready")).toBeNull();
});

it("shows the configured shortcut in Dictation settings", async () => {
  prepareApp();
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { parello: { postMessage: async () => ({ ok: true, value: {
      permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
      shortcuts: { key: "fn", label: "fn", running: true, error: null },
      audio_devices: [], selected_audio_device_id: null,
    } }) } } },
  });
  vi.mocked(api.getDictationPreferences).mockResolvedValue({
    version: 1, setup_version: 1, setup_skipped: false, history_enabled: true, audio_retention: "never",
    language: "auto", stt_profile: "fast", cleanup_enabled: false, local_model: "qwen3.5:4b",
  });
  render(<App />);

  const settings = await screen.findByRole("region", { name: "Dictation settings" });
  expect(within(settings).getByText("Shortcut")).toBeTruthy();
  expect(screen.getByText("Hold to talk. Double-press for hands-free.")).toBeTruthy();
  expect(within(settings).getByRole("button", { name: "Change dictation shortcut" })).toBeTruthy();
  expect(screen.getByText(/Press the globe \(fn\) key to/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Change in Settings" })).toBeNull();
  expect(await screen.findByText("Fast profile · Cleanup off")).toBeTruthy();
  expect(await screen.findByText("Use your shortcut in any app. Your dictations will appear here.")).toBeTruthy();
});

it("focuses history search with the advertised command shortcut", () => {
  prepareApp();
  render(<App />);
  const search = screen.getByRole("searchbox", { name: "Search your dictations" });

  fireEvent.keyDown(window, { key: "k", metaKey: true });

  expect(document.activeElement).toBe(search);
});

it("clears the history search with Escape", async () => {
  prepareApp();
  render(<App />);
  const search = screen.getByRole("searchbox", { name: "Search your dictations" }) as HTMLInputElement;

  fireEvent.change(search, { target: { value: "budget" } });
  expect(search.value).toBe("budget");
  fireEvent.keyDown(search, { key: "Escape" });

  expect(search.value).toBe("");
});

it("labels a background cleanup in progress and hides Retry Cleanup until it settles", async () => {
  prepareApp();
  vi.mocked(api.listDictationHistory).mockResolvedValue({
    items: [dictation({ cleanup_status: "pending", final_text: "we ship 42 things" })],
    next_cursor: null,
  });
  render(<App />);

  expect(await screen.findByText("Cleaning up…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry Cleanup" })).toBeNull();
});

it("shows saved transcript recovery, cleanup retry, and copies the selected text", async () => {
  prepareApp();
  vi.mocked(api.listDictationHistory).mockResolvedValue({
    items: [dictation({
      cleanup_status: "failed",
      final_text: "we ship 42 things",
      cleanup_warning: "Local cleanup is unavailable; original text kept.",
      paste_status: null,
      paste_reason: null,
      paste_at: null,
    })],
    next_cursor: null,
  });
  const retried = dictation({
    cleanup_status: "completed",
    cleanup_warning: null,
    final_text: "We ship 42 things.",
    paste_status: null,
    paste_reason: null,
    paste_at: null,
  });
  const retryCleanup = vi.spyOn(api, "retryDictationCleanup").mockResolvedValue(retried);
  const writeText = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<App />);

  expect(await screen.findByText("we ship 42 things")).toBeTruthy();
  expect(screen.getByText("Local cleanup is unavailable; original text kept.")).toBeTruthy();
  expect(screen.getByText("Cleanup failed. Your raw text is safe.")).toBeTruthy();
  expect(screen.getByText("Cleanup model: qwen3.5:4b")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Copy transcript" }));
  expect(writeText).toHaveBeenCalledWith("we ship 42 things");
  await user.click(screen.getByRole("button", { name: "Retry Cleanup" }));
  expect(await screen.findByText("We ship 42 things.")).toBeTruthy();
  expect(retryCleanup).toHaveBeenCalledWith("history-1");
  expect(retryCleanup.mock.calls[0]).toEqual(["history-1"]);
});

it.each([
  ["verified", "Inserted (verified)"],
  ["dispatched", "Sent, unverified"],
  ["skipped", "Not inserted"],
  ["failed", "Insertion failed"],
  [null, "Outcome unavailable"],
] as const)("labels paste status %s accurately", async (paste_status, label) => {
  prepareApp();
  vi.mocked(api.listDictationHistory).mockResolvedValue({
    items: [dictation({ paste_status, paste_reason: null })],
    next_cursor: null,
  });
  render(<App />);

  expect(await screen.findByText(label)).toBeTruthy();
});

it("debounces history search for 300ms and returns to the first page when cleared", async () => {
  prepareApp();
  vi.useFakeTimers();
  const list = vi.mocked(api.listDictationHistory);
  render(<App />);
  await act(async () => { await Promise.resolve(); });
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenLastCalledWith({ query: "", limit: 25 });

  fireEvent.change(screen.getByRole("searchbox", { name: "Search your dictations" }), {
    target: { value: "hello world" },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenLastCalledWith({ query: "hello world", limit: 25 });

  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(list).toHaveBeenCalledTimes(3);
  expect(list).toHaveBeenLastCalledWith({ query: "", limit: 25 });
});

it("uses keyset cursors for ten-item follow-up pages", async () => {
  prepareApp();
  vi.mocked(api.listDictationHistory).mockResolvedValue({
    items: [dictation()],
    next_cursor: "stable/cursor",
  });
  const user = userEvent.setup();
  const loadMoreResponse = { items: [], next_cursor: null };
  vi.mocked(api.listDictationHistory).mockResolvedValueOnce({
    items: [dictation()],
    next_cursor: "stable/cursor",
  }).mockResolvedValueOnce(loadMoreResponse);
  render(<App />);
  await screen.findByText("We ship 42 things.");
  await user.click(screen.getByRole("button", { name: "Load more" }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(api.listDictationHistory).toHaveBeenCalledTimes(2);
  expect(api.listDictationHistory).toHaveBeenLastCalledWith({
    query: "",
    before: "stable/cursor",
    limit: 10,
  });
});

it("searches local dictation history with its stable next-page cursor", async () => {
  const page = { items: [], next_cursor: "cursor/one" };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => page,
  });
  vi.stubGlobal("fetch", fetchMock);
  const dictationApi = api as typeof api & {
    listDictationHistory: (params: {
      query: string;
      before?: string;
      limit: number;
    }) => Promise<typeof page>;
  };

  expect(typeof dictationApi.listDictationHistory).toBe("function");
  const result = await dictationApi.listDictationHistory({
    query: "مرحبا 100%",
    before: "cursor/one",
    limit: 10,
  });

  const requested = new URL(fetchMock.mock.calls[0][0] as string, window.location.origin);
  expect(requested.pathname).toBe("/api/dictation-history");
  expect(requested.searchParams.get("query")).toBe("مرحبا 100%");
  expect(requested.searchParams.get("before")).toBe("cursor/one");
  expect(requested.searchParams.get("limit")).toBe("10");
  expect(result).toEqual(page);
});

it("loads dictation retention and cleanup preferences", async () => {
  const preferences = {
    version: 1,
    setup_version: 1,
    setup_skipped: false,
    history_enabled: true,
    audio_retention: "never",
    language: "auto",
    stt_profile: "accurate",
    cleanup_enabled: true,
    local_model: "qwen3.5:4b",
  };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => preferences,
  });
  vi.stubGlobal("fetch", fetchMock);
  const dictationApi = api as typeof api & {
    getDictationPreferences: () => Promise<typeof preferences>;
  };

  expect(typeof dictationApi.getDictationPreferences).toBe("function");
  await expect(dictationApi.getDictationPreferences()).resolves.toEqual(preferences);
  expect(fetchMock.mock.calls[0][0]).toBe("/api/dictation-preferences");
});

it("deletes only the selected dictation history record", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  vi.stubGlobal("fetch", fetchMock);
  const dictationApi = api as typeof api & {
    deleteDictationHistory: (id: string) => Promise<null>;
  };

  expect(typeof dictationApi.deleteDictationHistory).toBe("function");
  await expect(dictationApi.deleteDictationHistory("record/42")).resolves.toBeNull();
  expect(fetchMock.mock.calls[0][0]).toBe("/api/dictation-history/record%2F42");
  expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
});

it("retries cleanup by stored record id without sending text or a paste action", async () => {
  const record = { id: "record-42", raw_text: "Keep 42 items.", final_text: "Keep 42 items." };
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => record,
  });
  vi.stubGlobal("fetch", fetchMock);
  const dictationApi = api as typeof api & {
    retryDictationCleanup: (id: string) => Promise<typeof record>;
  };

  expect(typeof dictationApi.retryDictationCleanup).toBe("function");
  await expect(dictationApi.retryDictationCleanup("record-42")).resolves.toEqual(record);
  expect(fetchMock.mock.calls[0][0]).toBe("/api/dictation-history/record-42/cleanup");
  expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
  expect(fetchMock.mock.calls[0][1]).not.toHaveProperty("body");
});
