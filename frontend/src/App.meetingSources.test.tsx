import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import App from "./App";

const start = vi.fn();
const idle = {
  active: false, ready: false, stopping: false, transcriptionReady: false, saved: false, finalized: "", draft: "",
  segments: [], segmentRevision: 0, lagSeconds: null,
  level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, startedAt: 0, pausedAt: null, modelTag: "", notice: null,
};
vi.mock("./hooks/useLiveSession", async (original) => ({
  ...await original<typeof import("./hooks/useLiveSession")>(),
  useLiveSession: () => ({ live: idle, start, stop: vi.fn(), pause: vi.fn(), resume: vi.fn() }),
}));

/** Opens the app with these saved settings and presses the Flow Bar's record button. */
async function recordFromFlowBar(saved: object, action = "start") {
  const answers: Record<string, unknown> = {
    "/api/settings": { mode: "transcribe", language: "auto", ...saved },
    "/api/capabilities": {
      asr_backend: "parakeet", asr_model: "parakeet", asr_cached: true, diarization_available: true,
      languages: [], audio_extensions: [], live: { available: true, cached: true, error: null, model: "parakeet" },
    },
    "/api/jobs": { jobs: [] },
    "/api/live/recoveries": { sessions: [] },
  };
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = input.split("?")[0];
    calls.push(path);
    return new Response(JSON.stringify(answers[path] ?? { detail: "Not here." }), { status: path in answers ? 200 : 404 });
  }));
  render(<App />);
  await waitFor(() => expect(calls).toEqual(expect.arrayContaining(["/api/settings", "/api/capabilities"])));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  act(() => { window.dispatchEvent(new CustomEvent("parello:meeting-command", { detail: { action } })); });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  start.mockReset();
});

it("records what was last chosen on Transcribe from the Flow Bar", async () => {
  await recordFromFlowBar({ meeting_sources: ["microphone", "system"] });
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ sources: ["microphone", "system"] }));
});

it("records the microphone from the Flow Bar when nothing was chosen", async () => {
  await recordFromFlowBar({});
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ sources: ["microphone"] }));
});

it("records both sides when the Flow Bar asks about a meeting, whatever is saved", async () => {
  await recordFromFlowBar({ meeting_sources: ["microphone"] }, "start-both");
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ sources: ["microphone", "system"] }));
});
