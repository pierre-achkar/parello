import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../dictation/nativeBridge", () => ({
  nativeBridge: { reportMeetingState: vi.fn(async () => ({ accepted: true })) },
}));

import { nativeBridge } from "../dictation/nativeBridge";
import { useFlowBarMeeting } from "./useFlowBarMeeting";
import type { LiveState } from "./useLiveSession";

const IDLE = { active: false, stopping: false, startedAt: 0, pausedAt: null, notice: null } as LiveState;
const report = vi.mocked(nativeBridge.reportMeetingState);

const command = (action: string) => act(() => {
  window.dispatchEvent(new CustomEvent("parello:meeting-command", { detail: { action } }));
});

function mount(live: LiveState, startBlockedReason: string | null = null) {
  const handlers = { onStart: vi.fn(), onStop: vi.fn(), onShowLive: vi.fn() };
  const view = renderHook((props: { live: LiveState }) =>
    useFlowBarMeeting({ live: props.live, reminder: true, indicator: true, suggestion: true, startBlockedReason, ...handlers }), { initialProps: { live } });
  return { ...handlers, ...view };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("runs the app's own start, stop and show-live paths for Flow Bar commands", () => {
  const { onStart, onStop, onShowLive } = mount(IDLE);
  command("start");
  command("stop");
  command("show-live");
  command("delete-everything");
  expect(onStart).toHaveBeenCalledOnce();
  expect(onStop).toHaveBeenCalledOnce();
  expect(onShowLive).toHaveBeenCalledOnce();
});

it("reports the quiet warning and runs keep from the Flow Bar", () => {
  const onKeep = vi.fn();
  const live = { ...IDLE, active: true, startedAt: 5 };
  const view = renderHook((props: { quiet: { stopsAt: number | null } | null }) => useFlowBarMeeting({
    live, reminder: true, indicator: true, suggestion: true, startBlockedReason: null,
    onStart: vi.fn(), onStop: vi.fn(), onShowLive: vi.fn(), onKeep, quiet: props.quiet,
  }), { initialProps: { quiet: null as { stopsAt: number | null } | null } });
  view.rerender({ quiet: { stopsAt: 9000 } });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ state: "recording", quiet: { stopsAt: 9000 } }));
  view.rerender({ quiet: { stopsAt: null } });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ quiet: {} }));
  command("keep");
  expect(onKeep).toHaveBeenCalledOnce();
});

it("reports an honest error instead of starting when recording is blocked or already running", () => {
  const blocked = mount(IDLE, "Live model is not ready.");
  command("start");
  expect(blocked.onStart).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith({ state: "error", message: "Live model is not ready." });
  blocked.unmount();

  const running = mount({ ...IDLE, active: true });
  report.mockClear();
  command("start");
  expect(running.onStart).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalledWith(expect.objectContaining({ state: "error" }));
});

it("mirrors recording, stopping and idle, and surfaces an interruption", () => {
  const { rerender } = mount(IDLE);
  // The suggestion flag is reported at startup so the app does not wait for a meeting state change.
  expect(report).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith({ state: "idle", suggestion: true });

  rerender({ live: { ...IDLE, active: true, startedAt: 1234 } });
  expect(report).toHaveBeenLastCalledWith({ state: "recording", startedAt: 1234, reminder: true, indicator: true, suggestion: true, paused: false });
  rerender({ live: { ...IDLE, active: true, startedAt: 1234, stopping: true } });
  expect(report).toHaveBeenLastCalledWith({ state: "stopping" });
  rerender({ live: IDLE });
  expect(report).toHaveBeenLastCalledWith({ state: "idle" });

  rerender({ live: { ...IDLE, active: true } });
  expect(report).toHaveBeenLastCalledWith({ state: "recording", startedAt: undefined, reminder: true, indicator: true, suggestion: true, paused: false });
  rerender({ live: { ...IDLE, notice: "Saved audio is preserved." } });
  expect(report).toHaveBeenLastCalledWith({ state: "error", message: "Saved audio is preserved." });
});

it("tells the app about a pause and about continuing with the shifted start", () => {
  const live = { ...IDLE, active: true, startedAt: 1000 };
  const { rerender } = mount(live);
  rerender({ live: { ...live, pausedAt: 5000 } });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ state: "recording", startedAt: 1000, paused: true }));
  rerender({ live: { ...live, startedAt: 3000 } });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ state: "recording", startedAt: 3000, paused: false }));
});

it("keeps the recording running when an app shell refuses the report", async () => {
  report.mockRejectedValueOnce(new Error("Invalid request"));
  const { onStop } = mount({ ...IDLE, active: true, startedAt: 1, pausedAt: 5 });
  await act(async () => { await Promise.resolve(); });
  expect(onStop).not.toHaveBeenCalled();
});

it("records both sides for the Flow Bar's meeting question, with the same guards", () => {
  const { onStart } = mount(IDLE);
  command("start-both");
  command("start");
  expect(onStart.mock.calls).toEqual([[true], [false]]);
  cleanup();

  const blocked = mount(IDLE, "Live model is not ready.");
  report.mockClear();
  command("start-both");
  expect(blocked.onStart).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith({ state: "error", message: "Live model is not ready." });
});
