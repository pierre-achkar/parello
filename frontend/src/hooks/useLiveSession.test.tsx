import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../dictation/nativeBridge", () => ({
  nativeBridge: {
    startMeetingCapture: vi.fn(async () => ({ started: true })),
    stopMeetingCapture: vi.fn(async () => ({ stopped: true })),
    cancelMeetingCapture: vi.fn(async () => undefined),
  },
}));

import { nativeBridge } from "../dictation/nativeBridge";
import { elapsedSeconds, useLiveSession, type LiveState } from "./useLiveSession";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  FakeWebSocket.instances = [];
});

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType = "";
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(_url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBufferLike) {
    if (typeof data === "string") this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  disconnect(code: number, reason = "") {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(Object.assign(new Event("close"), { code, reason }) as CloseEvent);
  }

  message(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  receive(message: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  drop() {
    this.disconnect(1006);
  }
}

function captureReady() {
  return {
    type: "capture_ready",
    session_id: "meeting-test",
    source_ids: ["microphone", "system"],
    protocol: 2,
    capture_epoch: "test-epoch",
    resumed: false,
    next_sequences: { microphone: 0, system: 0 },
  };
}

function sendNativeFrame(sequence: number, timestamp_s: number) {
  const samples = new Float32Array([0.25, 0.5]);
  const bytes = new Uint8Array(samples.buffer);
  const binary = String.fromCharCode(...bytes);
  window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: {
      type: "frame", source_id: "microphone", sequence, timestamp_s,
      pcm_base64: btoa(binary),
    },
  }));
}

it("says in plain words that the connection closed before recording started", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });

  act(() => FakeWebSocket.instances[0].open());
  expect(result.current.live.active).toBe(true);

  act(() => FakeWebSocket.instances[0].disconnect(1006));

  expect(result.current.live.active).toBe(false);
  expect(result.current.live.notice).toBeTruthy();
  expect(result.current.live.notice).toBe("The recording could not start. Try again. If it keeps happening, quit Parello and open it again.");
});

it("keeps a backend busy response visible after cleaning up the socket", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("alert", vi.fn());
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });

  act(() => FakeWebSocket.instances[0].open());
  act(() => FakeWebSocket.instances[0].message({ type: "busy", message: "Parello is writing a brief. Try again when it is finished." }));

  expect(result.current.live.active).toBe(false);
  expect(result.current.live.notice).toBe("Parello is writing a brief. Try again when it is finished.");
});

it("keeps capture active and explains that live transcription is catching up", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });

  const socket = FakeWebSocket.instances[0];
  await act(async () => socket.open());
  await act(async () => socket.message(captureReady()));

  expect(result.current.live.active).toBe(true);
  expect(result.current.live.ready).toBe(true);
  expect(result.current.live.transcriptionReady).toBe(false);
  expect(result.current.live.notice).toBe("Live text is getting ready…");

  await act(async () => socket.message({ type: "ready", backend: "parakeet", model: "fake-model" }));
  expect(result.current.live.transcriptionReady).toBe(true);
  await act(async () => socket.message({ type: "job", id: "job-1" }));
});

it("keeps a backend startup error visible after cleaning up the socket", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("alert", vi.fn());
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });

  act(() => FakeWebSocket.instances[0].open());
  act(() => FakeWebSocket.instances[0].message({ type: "error", message: "The local model is unavailable." }));

  expect(result.current.live.active).toBe(false);
  expect(result.current.live.notice).toBe("The local model is unavailable.");
});

it("keeps a native microphone startup failure visible after cleaning up the socket", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockRejectedValue(new Error("microphone unavailable"));
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });

  act(() => FakeWebSocket.instances[0].open());
  act(() => FakeWebSocket.instances[0].message(captureReady()));
  await act(async () => { await Promise.resolve(); });

  expect(result.current.live.active).toBe(false);
  expect(result.current.live.notice).toBe("The recording could not start. microphone unavailable.");
});

it("does not restart a source already marked failed in the resumed journal", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const startCapture = vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => result.current.start({
    sources: ["microphone", "system"], deviceID: null, language: "auto",
  }));
  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  await act(async () => socket.message({
    ...captureReady(), session_id: "meeting-with-failed-mic", failed_sources: ["microphone"],
  }));
  await act(async () => { await Promise.resolve(); });

  const start = JSON.parse(socket.sent[0]);
  expect(start.sources.map((source: { id: string }) => source.id)).toEqual(["microphone", "system"]);
  expect(startCapture).toHaveBeenCalledWith(["system"], null);
  expect(result.current.live.sourceLabels.microphone).toBe("Microphone (stopped)");
  expect(result.current.live.ready).toBe(true);
  await act(async () => socket.message({ type: "job", id: "job-1" }));
});

it("resends Stop after reconnecting when the first Stop was not confirmed", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  vi.spyOn(nativeBridge, "stopMeetingCapture").mockResolvedValue({ stopped: true });
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => result.current.start({
    sources: ["microphone"], deviceID: null, language: "en",
  }));
  const first = FakeWebSocket.instances[0];
  await act(async () => first.open());
  await act(async () => {
    first.receive({ ...captureReady(), source_ids: ["microphone"] });
    await Promise.resolve();
  });
  await act(async () => { result.current.stop(); await Promise.resolve(); });
  expect(first.sent.map((item) => JSON.parse(item).type).filter((type) => type === "stop")).toHaveLength(1);
  expect(result.current.live.stopping).toBe(true);

  await act(async () => {
    first.drop();
    await vi.advanceTimersByTimeAsync(500);
  });
  const resumed = FakeWebSocket.instances[1];
  await act(async () => resumed.open());
  await act(async () => resumed.receive({
    ...captureReady(), source_ids: ["microphone"], session_id: "meeting-test",
    resumed: true, capture_epoch: "epoch-2", next_sequences: { microphone: 0 },
  }));

  expect(resumed.sent.map((item) => JSON.parse(item).type).filter((type) => type === "stop")).toHaveLength(1);
  await act(async () => resumed.receive({ type: "job", id: "job-1" }));
});

it("retries a busy response during reconnect within the recovery window", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const onInterrupted = vi.fn();
  const { result } = renderHook(() => useLiveSession(vi.fn(), onInterrupted));

  await act(async () => result.current.start({
    sources: ["microphone"], deviceID: null, language: "en",
  }));
  const first = FakeWebSocket.instances[0];
  await act(async () => first.open());
  await act(async () => first.receive({ ...captureReady(), source_ids: ["microphone"] }));
  await act(async () => {
    first.drop();
    await vi.advanceTimersByTimeAsync(500);
  });

  const busySocket = FakeWebSocket.instances[1];
  await act(async () => busySocket.open());
  await act(async () => busySocket.receive({ type: "busy", message: "A live recording is already in progress." }));
  expect(onInterrupted).not.toHaveBeenCalled();

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(FakeWebSocket.instances).toHaveLength(3);
  await act(async () => FakeWebSocket.instances[2].receive({ type: "job", id: "job-1" }));
});

it("says why when the server refuses to continue during a reconnect", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const onInterrupted = vi.fn();
  const { result } = renderHook(() => useLiveSession(vi.fn(), onInterrupted));

  await act(async () => result.current.start({
    sources: ["microphone"], deviceID: null, language: "en",
  }));
  const first = FakeWebSocket.instances[0];
  await act(async () => first.open());
  await act(async () => first.receive({ ...captureReady(), source_ids: ["microphone"] }));
  await act(async () => {
    first.drop();
    await vi.advanceTimersByTimeAsync(500);
  });
  const second = FakeWebSocket.instances[1];
  await act(async () => second.open());
  await act(async () => second.receive({ type: "error", message: "This recording could not be continued." }));

  expect(result.current.live.notice).toBe("This recording could not be continued. What was recorded until then is saved.");
  expect(onInterrupted).toHaveBeenCalledOnce();
});

it("stops after every selected meeting audio source fails, even after reporting the first failure", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  const stopCapture = vi.spyOn(nativeBridge, "stopMeetingCapture").mockResolvedValue({ stopped: true });
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone", "system"],
      deviceID: null,
      language: "auto",
    });
  });

  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  act(() => socket.message(captureReady()));
  await act(async () => { await Promise.resolve(); });

  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "microphone", message: "Microphone disconnected" },
  })));
  expect(socket.sent.map((message) => JSON.parse(message).type)).toContain("source_failure");
  act(() => socket.message({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "test-epoch" }));
  expect(stopCapture).not.toHaveBeenCalled();
  expect(result.current.live.ready).toBe(true);
  // The next live text clears a notice, so this message is not one.
  act(() => socket.message({ type: "partial", segments: [] }));
  expect(result.current.live.sourceStopped)
    .toEqual({ title: "Microphone stopped", text: "Your voice is no longer recorded. To record it again, stop and start a new recording." });

  const systemPcm = new Uint8Array(new Float32Array([0.5]).buffer);
  let systemBinary = "";
  for (const byte of systemPcm) systemBinary += String.fromCharCode(byte);
  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: {
      type: "frame", source_id: "system", sequence: 0, timestamp_s: 0,
      pcm_base64: btoa(systemBinary), level: 0.5,
    },
  })));
  expect(socket.sent.map((message) => JSON.parse(message)).filter((message) => message.type === "audio"))
    .toContainEqual(expect.objectContaining({ type: "audio", source_id: "system" }));
  act(() => socket.message({ type: "ack", source_id: "system", sequence: 0, capture_epoch: "test-epoch" }));
  expect(stopCapture).not.toHaveBeenCalled();

  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "microphone", message: "Repeated microphone error" },
  })));
  expect(socket.sent.map((message) => JSON.parse(message).type).filter((type) => type === "source_failure")).toHaveLength(1);
  act(() => socket.message({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "test-epoch" }));

  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "system", message: "System audio stopped" },
  })));
  act(() => socket.message({ type: "source_failure_ack", source_id: "system", capture_epoch: "test-epoch" }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  expect(stopCapture).toHaveBeenCalledTimes(1);
  expect(socket.sent.map((message) => JSON.parse(message).type).filter((type) => type === "stop")).toHaveLength(1);
  expect(result.current.live.notice).toBe("System audio stopped: System audio stopped. The recording ends here; everything until now is saved.");
  expect(result.current.live.ready).toBe(false);
});

it("waits for a pending audio acknowledgement before reporting its source failure", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  vi.spyOn(nativeBridge, "stopMeetingCapture").mockResolvedValue({ stopped: true });
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });
  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  act(() => socket.message(captureReady()));
  await act(async () => { await Promise.resolve(); });

  const pcm = new Uint8Array(new Float32Array([0.25]).buffer);
  let binary = "";
  for (const byte of pcm) binary += String.fromCharCode(byte);
  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: {
      type: "frame", source_id: "microphone", sequence: 0, timestamp_s: 0,
      pcm_base64: btoa(binary), level: 0.25,
    },
  })));
  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "microphone", message: "Microphone disconnected" },
  })));
  expect(socket.sent.map((message) => JSON.parse(message).type).filter((type) => type === "source_failure")).toHaveLength(0);

  act(() => socket.message({ type: "ack", source_id: "microphone", sequence: 0, capture_epoch: "test-epoch" }));
  expect(socket.sent.map((message) => JSON.parse(message).type).filter((type) => type === "source_failure")).toHaveLength(1);
  act(() => socket.message({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "test-epoch" }));
});

it("reports a source failure that races with Stop before sending the final stop message", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  let resolveStop!: (value: { stopped: boolean }) => void;
  vi.spyOn(nativeBridge, "stopMeetingCapture").mockImplementation(() => new Promise((resolve) => {
    resolveStop = resolve;
  }));
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });
  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  act(() => socket.message(captureReady()));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(nativeBridge.startMeetingCapture).toHaveBeenCalledTimes(1);
  expect(result.current.live.ready).toBe(true);
  await act(async () => { result.current.stop(); await Promise.resolve(); await Promise.resolve(); });
  expect(nativeBridge.stopMeetingCapture).toHaveBeenCalledTimes(1);

  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "microphone", message: "Microphone disconnected during Stop" },
  })));
  const beforeStopCompletes = socket.sent.map((message) => JSON.parse(message).type);
  expect(beforeStopCompletes).toContain("source_failure");
  expect(beforeStopCompletes).not.toContain("stop");

  act(() => socket.message({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "test-epoch" }));
  await act(async () => { resolveStop({ stopped: true }); await Promise.resolve(); });
  const sentTypes = socket.sent.map((message) => JSON.parse(message).type);
  expect(sentTypes.lastIndexOf("source_failure")).toBeLessThan(sentTypes.lastIndexOf("stop"));
});

it("ignores late live partials after the completed job has replaced the draft", async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true });
  vi.spyOn(nativeBridge, "stopMeetingCapture").mockResolvedValue({ stopped: true });
  const onJob = vi.fn();
  const { result } = renderHook(() => useLiveSession(onJob));

  await act(async () => {
    await result.current.start({
      sources: ["microphone"],
      deviceID: null,
      language: "auto",
    });
  });
  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  act(() => socket.message(captureReady()));
  await act(async () => { await Promise.resolve(); });
  await act(async () => { result.current.stop(); await Promise.resolve(); await Promise.resolve(); });

  const pcm = new Uint8Array(new Float32Array([0.25]).buffer);
  let binary = "";
  for (const byte of pcm) binary += String.fromCharCode(byte);
  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: {
      type: "frame", source_id: "microphone", sequence: 0, timestamp_s: 0,
      pcm_base64: btoa(binary), level: 0.25,
    },
  })));
  expect(socket.sent.map((message) => JSON.parse(message).type).filter((type) => type === "audio")).toHaveLength(0);

  act(() => socket.message({ type: "job", id: "job-1" }));
  expect(onJob).toHaveBeenCalledTimes(1);

  act(() => socket.message({ type: "partial", finalized: "late transcript", draft: "late draft" }));
  expect(result.current.live.finalized).toBe("");
  expect(result.current.live.draft).toBe("");
});

it("resumes the same meeting and replays only frames the server has not saved", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const onJob = vi.fn();
  const onInterrupted = vi.fn();
  const { result } = renderHook(() => useLiveSession(onJob, onInterrupted));
  await act(async () => result.current.start({
    sources: ["microphone"], deviceID: null, language: "en",
  }));

  const first = FakeWebSocket.instances[0];
  await act(async () => first.open());
  expect(JSON.parse(first.sent[0]).resume_session_id).toBeUndefined();
  await act(async () => {
    first.receive({ type: "capture_ready", session_id: "meeting-1", source_ids: ["microphone"],
      protocol: 2, capture_epoch: "epoch-1", resumed: false, next_sequences: { microphone: 0 } });
    await Promise.resolve();
  });
  await act(async () => {
    sendNativeFrame(0, 0);
    sendNativeFrame(1, 0.25);
  });
  const firstAudioHeader = first.sent
    .map((item) => JSON.parse(item))
    .find((item) => item.type === "audio");
  expect(firstAudioHeader.capture_epoch).toBe("epoch-1");

  await act(async () => {
    first.drop();
    await vi.advanceTimersByTimeAsync(500);
  });
  const resumed = FakeWebSocket.instances[1];
  await act(async () => resumed.open());
  expect(JSON.parse(resumed.sent[0]).resume_session_id).toBe("meeting-1");

  await act(async () => resumed.receive({
    type: "capture_ready", session_id: "meeting-1", source_ids: ["microphone"],
    protocol: 2, capture_epoch: "epoch-2", resumed: true, next_sequences: { microphone: 1 },
  }));
  const replayedHeaders = resumed.sent
    .map((item) => JSON.parse(item))
    .filter((item) => item.type === "audio");
  expect(replayedHeaders.map((item) => item.sequence)).toEqual([1]);
  expect(replayedHeaders[0].capture_epoch).toBe("epoch-2");

  await act(async () => resumed.receive({
    type: "ack", source_id: "microphone", sequence: 1, durable: true, capture_epoch: "epoch-2",
  }));
  await act(async () => {
    result.current.stop();
    await Promise.resolve();
  });
  expect(resumed.sent.map((item) => JSON.parse(item).type)).toContain("stop");
  await act(async () => resumed.receive({ type: "job", id: "job-1" }));
  expect(onJob).toHaveBeenCalledOnce();
  expect(onInterrupted).not.toHaveBeenCalled();
});

it("retries a source failure after reconnect until the journal acknowledges it", async () => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const { result } = renderHook(() => useLiveSession(vi.fn()));
  await act(async () => result.current.start({
    sources: ["microphone"], deviceID: null, language: "en",
  }));

  const first = FakeWebSocket.instances[0];
  await act(async () => first.open());
  await act(async () => {
    first.receive({ ...captureReady(), session_id: "meeting-1", capture_epoch: "epoch-1" });
    await Promise.resolve();
  });
  act(() => window.dispatchEvent(new CustomEvent("parello:meeting-event", {
    detail: { type: "source_error", source_id: "microphone", message: "Microphone disconnected" },
  })));
  expect(first.sent.map((item) => JSON.parse(item)).filter((item) => item.type === "source_failure"))
    .toHaveLength(1);

  await act(async () => {
    first.drop();
    await vi.advanceTimersByTimeAsync(500);
  });
  const resumed = FakeWebSocket.instances[1];
  await act(async () => resumed.open());
  await act(async () => resumed.receive({
    ...captureReady(), session_id: "meeting-1", capture_epoch: "epoch-2", resumed: true,
  }));
  const retried = resumed.sent.map((item) => JSON.parse(item)).filter((item) => item.type === "source_failure");
  expect(retried).toHaveLength(1);
  expect(retried[0]).toMatchObject({
    type: "source_failure", source_id: "microphone", message: "Microphone disconnected",
    capture_epoch: "epoch-2",
  });

  await act(async () => {
    resumed.receive({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "epoch-2" });
    resumed.drop();
    await vi.advanceTimersByTimeAsync(500);
  });
  const reconnected = FakeWebSocket.instances[2];
  await act(async () => reconnected.open());
  await act(async () => reconnected.receive({
    ...captureReady(), session_id: "meeting-1", capture_epoch: "epoch-3", resumed: true,
  }));
  expect(reconnected.sent.map((item) => JSON.parse(item)).filter((item) => item.type === "source_failure"))
    .toHaveLength(0);
  await act(async () => reconnected.receive({ type: "job", id: "job-1" }));
});

/** Starts a recording at 0 ms with a clock the test moves, ready to receive 1 s native frames. */
async function recordForPause(sources: ("microphone" | "system")[] = ["microphone"]) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const onInterrupted = vi.fn();
  const { result } = renderHook(() => useLiveSession(vi.fn(), onInterrupted));
  await act(async () => result.current.start({ sources, deviceID: null, language: "en" }));
  const socket = FakeWebSocket.instances[0];
  await act(async () => socket.open());
  await act(async () => socket.receive({ ...captureReady(), source_ids: sources }));
  return { result, socket, onInterrupted };
}

const PCM_SECOND = btoa(String.fromCharCode(...new Uint8Array(new Float32Array(4_000).fill(0.5).buffer)).repeat(4));

const at = (seconds: number) => vi.setSystemTime(1_000_000 + seconds * 1000);

function meetingEvent(detail: Record<string, unknown>) {
  act(() => { window.dispatchEvent(new CustomEvent("parello:meeting-event", { detail })); });
}

/** A native 1 s frame, delivered when its last sample has been captured. */
function frame(sequence: number, source_id = "microphone", offset = 0) {
  at(sequence + 1 + offset);
  meetingEvent({ type: "frame", source_id, sequence, timestamp_s: sequence + offset, level: 0.4, pcm_base64: PCM_SECOND });
}

function audioHeaders(socket: FakeWebSocket) {
  return socket.sent.map((item) => JSON.parse(item)).filter((item) => item.type === "audio");
}

async function ack(socket: FakeWebSocket) {
  for (const { source_id, sequence } of audioHeaders(socket)) {
    await act(async () => socket.receive({ type: "ack", source_id, sequence, capture_epoch: "test-epoch" }));
  }
}

const sentOf = (socket: FakeWebSocket, type: string) =>
  socket.sent.map((item) => JSON.parse(item)).filter((item) => item.type === type);

it("saves nothing while paused and numbers the audio without a hole", async () => {
  const { result, socket } = await recordForPause();
  frame(0); act(() => result.current.pause());
  frame(5); frame(6);
  expect(result.current.live.pausedAt).not.toBeNull();
  expect(audioHeaders(socket).map((h) => h.sequence)).toEqual([0]);
  act(() => result.current.resume());
  expect(result.current.live.pausedAt).toBeNull();
});

it("cuts two pauses out of both sources and keeps them in step", async () => {
  const { result, socket } = await recordForPause(["microphone", "system"]);
  const both = async (sequence: number) => {
    frame(sequence); frame(sequence, "system", 0.25);
    await ack(socket);
  };
  await both(0);
  at(1.5); act(() => result.current.pause());
  await both(1); await both(2);
  at(3.75); act(() => result.current.resume());
  await both(3);
  at(4.5); act(() => result.current.pause());
  await both(4);
  at(5.5); act(() => result.current.resume());
  await both(5); await both(6);

  for (const [source, first] of [["microphone", 0], ["system", 0.25]] as const) {
    const headers = audioHeaders(socket).filter((h) => h.source_id === source);
    expect(headers.map((h) => h.sequence)).toEqual(headers.map((_, index) => index));
    expect(headers[0].timestamp_s).toBe(first);
    headers.slice(1).forEach((h, index) => expect(h.timestamp_s).toBeGreaterThan(headers[index].timestamp_s));
    // Both sources end where 7 s (7.25 s) of capture minus 3.25 s of pause ends.
    expect(headers.at(-1).timestamp_s).toBeCloseTo(6 + first - 3.25, 3);
  }
});

it("keeps frames that were waiting or arrive late when Pause is pressed", async () => {
  const { result, socket } = await recordForPause();
  frame(0); frame(1); frame(2); frame(3); // two in flight, two waiting
  at(4.5); act(() => result.current.pause());
  frame(4); // holds 4.0–4.5, said before the press
  await ack(socket); await ack(socket); await ack(socket);
  expect(audioHeaders(socket).map((h) => [h.sequence, h.timestamp_s])).toEqual([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]]);
});

it("stops from a pause with a count that matches the saved audio, also when paused before the first frame", async () => {
  const { result, socket } = await recordForPause();
  at(0.5); act(() => result.current.pause());
  frame(0); frame(1);
  await ack(socket);
  await act(async () => { result.current.stop(); });
  act(() => result.current.resume()); // too late: stopping
  expect(result.current.live.pausedAt).not.toBeNull();
  expect(audioHeaders(socket)).toHaveLength(1);
  expect(sentOf(socket, "stop")[0].last_sequences).toEqual({ microphone: 1 });
});

it("saves the last words when Stop follows Resume at once", async () => {
  let finishStop!: () => void;
  const { result, socket } = await recordForPause();
  vi.mocked(nativeBridge.stopMeetingCapture).mockImplementationOnce(() => new Promise((resolve) => { finishStop = () => resolve({ stopped: true }); }));
  frame(0); act(() => result.current.pause());
  frame(1);
  at(2.5); act(() => { result.current.resume(); });
  await act(async () => { result.current.stop(); });
  frame(2); // the tail the native capture sends while stopping
  await ack(socket);
  await act(async () => finishStop());
  expect(audioHeaders(socket).map((h) => h.sequence)).toEqual([0, 1]);
  expect(audioHeaders(socket)[1].timestamp_s).toBeCloseTo(1, 3);
  expect(sentOf(socket, "stop")[0].last_sequences).toEqual({ microphone: 2 });
});

it("shows no level while paused and keeps the silence detector out of it", async () => {
  const { result } = await recordForPause();
  frame(0);
  expect(result.current.live.frameLevels.microphone).toBe(0.4);
  act(() => result.current.pause());
  const before = result.current.live.frameLevels;
  meetingEvent({ type: "meter", source_id: "microphone", level: 0.9 });
  frame(1);
  expect(result.current.live.levels.microphone).toBe(0);
  expect(result.current.live.frameLevels).toBe(before);
});

it("reports a microphone unplugged or a Mac woken from sleep during a pause at the moment of the pause", async () => {
  const { result, socket } = await recordForPause();
  frame(0); await ack(socket);
  at(1.5); act(() => result.current.pause());
  frame(1); await ack(socket);
  at(4000);
  meetingEvent({ type: "source_error", source_id: "microphone", message: "Capture stopped when the Mac woke from sleep.", timestamp_s: 60 });
  await act(async () => { await Promise.resolve(); });
  expect(sentOf(socket, "source_failure")[0].timestamp_s).toBeCloseTo(1.5, 3);
  expect(result.current.live.notice).toBe("Microphone stopped: Capture stopped when the Mac woke from sleep. The recording ends here; everything until now is saved.");
  await act(async () => socket.receive({ type: "source_failure_ack", source_id: "microphone", capture_epoch: "test-epoch" }));
  expect(sentOf(socket, "stop")[0].last_sequences).toEqual({ microphone: 2 });
});

it("stays paused through a short connection loss and continues the numbering", async () => {
  const { result, socket } = await recordForPause();
  frame(0); await ack(socket);
  act(() => result.current.pause());
  await act(async () => { socket.drop(); await vi.advanceTimersByTimeAsync(500); });
  expect(result.current.live.notice).toBe("Reconnecting. Your recording continues…");
  const resumed = FakeWebSocket.instances[1];
  await act(async () => resumed.open());
  await act(async () => resumed.receive({ ...captureReady(), source_ids: ["microphone"], resumed: true, next_sequences: { microphone: 1 } }));
  expect(result.current.live.pausedAt).not.toBeNull();
  frame(1);
  act(() => result.current.resume());
  frame(2);
  expect(audioHeaders(resumed).map((h) => [h.sequence, h.timestamp_s])).toEqual([[1, 1]]);
});

it("survives a second short connection loss in the same pause", async () => {
  const { result, socket, onInterrupted } = await recordForPause();
  frame(0); await ack(socket);
  act(() => result.current.pause());
  const reconnect = async (epoch: string) => {
    await act(async () => { FakeWebSocket.instances.at(-1)!.drop(); await vi.advanceTimersByTimeAsync(500); });
    const next = FakeWebSocket.instances.at(-1)!;
    await act(async () => next.open());
    await act(async () => next.receive({ ...captureReady(), source_ids: ["microphone"], resumed: true, capture_epoch: epoch, next_sequences: { microphone: 1 } }));
    return next;
  };
  const second = await reconnect("epoch-2");
  expect(result.current.live.notice).toBeNull();
  await act(async () => second.receive({ type: "error", message: "The live model stopped." }));
  expect(result.current.live).toMatchObject({ active: true, notice: "The live model stopped. What was recorded is saved." });

  for (let sequence = 1; sequence <= 60; sequence++) frame(sequence);
  const third = await reconnect("epoch-3");
  expect(result.current.live).toMatchObject({ active: true, ready: true, notice: null });
  expect(result.current.live.pausedAt).not.toBeNull();
  expect(onInterrupted).not.toHaveBeenCalled();
  act(() => result.current.resume());
  frame(61); frame(62);
  expect(audioHeaders(third).map((h) => h.sequence)).toEqual([1, 2]);
});

it("clears the reconnect notice once the waiting audio is saved, also during a pause", async () => {
  const { result, socket } = await recordForPause();
  frame(0); act(() => result.current.pause());
  await act(async () => { socket.drop(); await vi.advanceTimersByTimeAsync(500); });
  const resumed = FakeWebSocket.instances[1];
  await act(async () => resumed.open());
  await act(async () => resumed.receive({ ...captureReady(), source_ids: ["microphone"], resumed: true }));
  expect(result.current.live.notice).toMatch(/reconnected/i);
  await ack(resumed);
  expect(result.current.live.notice).toBeNull();
});

it("shows today's error when the connection stays lost during a pause", async () => {
  const { result, socket, onInterrupted } = await recordForPause();
  frame(0); act(() => result.current.pause());
  await act(async () => {
    socket.drop();
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      const next = FakeWebSocket.instances.at(-1)!;
      if (next.readyState === FakeWebSocket.CONNECTING) next.drop();
    }
  });
  expect(result.current.live).toMatchObject({ active: false, pausedAt: null, notice: expect.stringMatching(/recording was interrupted\. What was recorded until then is saved\./) });
  expect(onInterrupted).toHaveBeenCalledOnce();
});

it("cannot pause before the recording is ready or while it stops, and pausing twice changes nothing", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const early = renderHook(() => useLiveSession(vi.fn())).result;
  act(() => early.current.pause());
  await act(async () => early.current.start({ sources: ["microphone"], deviceID: null, language: "en" }));
  act(() => early.current.pause());
  expect(early.current.live.pausedAt).toBeNull();
  cleanup();
  FakeWebSocket.instances = [];

  const { result } = await recordForPause();
  frame(0); act(() => result.current.pause());
  const pausedAt = result.current.live.pausedAt;
  at(3); act(() => result.current.pause());
  expect(result.current.live.pausedAt).toBe(pausedAt);
  act(() => result.current.resume());
  await act(async () => { result.current.stop(); });
  act(() => result.current.pause());
  expect(result.current.live.pausedAt).toBeNull();
});

it("counts only recorded time", async () => {
  const { result } = await recordForPause();
  frame(9); act(() => result.current.pause());
  at(70);
  expect(elapsedSeconds(result.current.live, Date.now())).toBe(10);
  act(() => result.current.resume());
  at(75);
  expect(elapsedSeconds(result.current.live, Date.now())).toBe(15);
  expect(elapsedSeconds({ startedAt: 0, pausedAt: null } as LiveState, Date.now())).toBe(0);
});

it("goes on with the microphone alone when macOS does not let system audio start", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(nativeBridge, "startMeetingCapture").mockResolvedValue({ started: true, sources: ["microphone"] });
  const { result } = renderHook(() => useLiveSession(vi.fn()));

  await act(async () => result.current.start({ sources: ["microphone", "system"], deviceID: null, language: "auto" }));
  const socket = FakeWebSocket.instances[0];
  act(() => socket.open());
  await act(async () => socket.message(captureReady()));

  expect(result.current.live.active).toBe(true);
  expect(result.current.live.ready).toBe(true);
  expect(result.current.live.microphoneOnly).toBe(true);
  expect(result.current.live.sourceStopped).toBeUndefined();
  expect(result.current.live.notice).toBeNull();
  expect(socket.sent.map((message) => JSON.parse(message)).filter((message) => message.type === "source_failure"))
    .toEqual([{ type: "source_failure", source_id: "system", timestamp_s: 0, message: "macOS hasn’t allowed it.", capture_epoch: "test-epoch" }]);
  act(() => socket.message({ type: "ready", backend: "parakeet", model: "fake-model" }));
  act(() => socket.message({ type: "partial", segments: [] }));
  expect(result.current.live.microphoneOnly).toBe(true);
  await act(async () => socket.message({ type: "job", id: "job-1" }));
});
