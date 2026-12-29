/** The live-recording session: native audio capture, WebSocket, and the draft text.
 *
 *  Held above the view switch in `App`, so a recording survives navigation --
 *  you can browse History or Settings while it keeps listening, exactly as the
 *  floating panel did before.
 */

import { useCallback, useRef, useState } from "react";

import { nativeBridge } from "../dictation/nativeBridge";
import { sentence } from "../format";
import type { Job, LiveMessage, MeetingAudioSource } from "../types";
import { applyLiveSegmentDelta, replayUnacknowledgedFrames } from "./liveProtocol";
import type { InFlightFrame, LiveSegment, PendingFrame } from "./liveProtocol";
import { PauseGate } from "./pauseGate";

const TARGET_RATE = 16000;
const RECONNECTED = "Reconnected. Catching up from saved audio…";
const SEND_SAMPLES = 16000; // 1 s at 16 kHz

export interface LiveState {
  active: boolean;
  ready: boolean;
  stopping: boolean;
  transcriptionReady: boolean;
  saved: boolean;
  finalized: string;
  draft: string;
  segments: LiveSegment[];
  segmentRevision: number;
  lagSeconds: number | null;
  level: number;
  levels: Record<string, number>;
  /** RMS of each captured frame (about 1 s), per source. `levels` also takes the native peak meter, which is livelier but
   *  reads a quiet room far above its RMS, so silence detection must use these. */
  frameLevels: Record<string, number>;
  sourceLabels: Record<string, string>;
  /** Moves forward by the length of each pause, so `now - startedAt` is recorded time. */
  startedAt: number;
  /** When the current pause began, or null while recording. */
  pausedAt: number | null;
  modelTag: string;
  notice: string | null;
  /** Both sides were asked for, but macOS did not let system audio start. */
  microphoneOnly?: boolean;
  /** One of two sources stopped and could not be started again. Lasting: the next live text clears a notice. */
  sourceStopped?: { title: string; text: string };
}

const IDLE: LiveState = {
  active: false, ready: false, stopping: false, transcriptionReady: false, saved: false, finalized: "", draft: "",
  segments: [], segmentRevision: 0, lagSeconds: null,
  level: 0, levels: {}, frameLevels: {}, sourceLabels: {}, startedAt: 0, pausedAt: null, modelTag: "", notice: null,
};

/** Recorded seconds; the time spent paused does not count. */
export const elapsedSeconds = (live: LiveState, now: number) =>
  live.startedAt ? Math.max(0, Math.floor(((live.pausedAt ?? now) - live.startedAt) / 1000)) : 0;

function explainBusyMessage(message: string): string {
  const owner = message.match(/^Local inference is busy \((live|file|transcribe|dictation|brief|diarize)\)\.?$/i)?.[1]?.toLowerCase();
  if (owner === "live") {
    return "Another Parello live recording is using the local model. Stop it in the other Parello window, then try again.";
  }
  if (owner === "file" || owner === "transcribe" || owner === "diarize") {
    return "A local transcription is using the model. Wait for it to finish, then try again.";
  }
  if (owner === "dictation") {
    return "Dictation is using the local model. Finish it, then try again.";
  }
  if (owner === "brief") {
    return "A meeting brief is using the local model. Wait for it to finish, then try again.";
  }
  return message;
}

export interface LiveStartOptions {
  sources: MeetingAudioSource[];
  deviceID: string | null;
  language: string;
}

export function useLiveSession(onJob: (job: Job) => void, onInterrupted?: () => void) {
  const [state, setState] = useState<LiveState>(IDLE);

  const ws = useRef<WebSocket | null>(null);
  const stopRequest = useRef<(() => void) | null>(null);
  const pauseRequest = useRef<{ pause: () => void; resume: () => void } | null>(null);
  const ready = useRef(false);
  const finished = useRef(false);
  const interruptionNotified = useRef(false);
  const nativeCaptureActive = useRef(false);
  const meetingEventListener = useRef<EventListener | null>(null);
  const sessionId = useRef<string | null>(null);
  const segmentsBuffer = useRef<LiveSegment[]>([]);
  const reconnectTimer = useRef<number | null>(null);
  const connectTimeout = useRef<number | null>(null);

  /** Tears down the capture and socket only. Callers decide what to re-render,
   *  since success, refusal and a dropped socket each need different follow-up. */
  const teardown = useCallback(() => {
    if (reconnectTimer.current !== null) window.clearTimeout(reconnectTimer.current);
    if (connectTimeout.current !== null) window.clearTimeout(connectTimeout.current);
    reconnectTimer.current = null;
    connectTimeout.current = null;
    sessionId.current = null;
    segmentsBuffer.current = [];
    ready.current = false;
    stopRequest.current = null;
    pauseRequest.current = null;
    if (meetingEventListener.current) {
      window.removeEventListener("parello:meeting-event", meetingEventListener.current);
      meetingEventListener.current = null;
    }
    if (nativeCaptureActive.current) {
      nativeCaptureActive.current = false;
      void nativeBridge.cancelMeetingCapture().catch(() => {});
    }
    if (ws.current) { try { ws.current.close(); } catch { /* already closing */ } }
    ws.current = null;
    setState(IDLE);
  }, []);

  const start = useCallback(async (options: LiveStartOptions) => {
    if (ws.current || sessionId.current || reconnectTimer.current !== null) return;

    const selectedSources = options.sources;
    if (!selectedSources.length) {
      setState({ ...IDLE, notice: "Select a microphone or system audio source before recording." });
      return;
    }

    let socket: WebSocket;
    let captureEpoch = "";
    segmentsBuffer.current = [];
    setState({ ...IDLE, active: true });

    const pending: Record<string, PendingFrame[]> = Object.fromEntries(selectedSources.map((source) => [source, []]));
    const pendingSamples: Record<string, number> = Object.fromEntries(selectedSources.map((source) => [source, 0]));
    const sentSamples: Record<string, number> = Object.fromEntries(selectedSources.map((source) => [source, 0]));
    const observedSequences: Record<string, number> = Object.fromEntries(selectedSources.map((source) => [source, 0]));
    const inFlight: Record<string, Map<number, InFlightFrame>> = Object.fromEntries(
      selectedSources.map((source) => [source, new Map<number, InFlightFrame>()]),
    );
    let stopping = false;
    let stopSent = false;
    let serverCaptureReady = false;
    let captureStopped = false;
    let captureStartedAt = 0;
    let nativeStartPromise: ReturnType<typeof nativeBridge.startMeetingCapture> | null = null;
    let reconnectStartedAt = 0;
    let reconnectAttempts = 0;
    let reconnecting = false;
    const gate = new PauseGate();
    const sourceFailures: Record<string, { timestamp_s: number; message: string }> = {};
    const inFlightSourceFailures = new Set<string>();
    const failedSources = new Set<string>();
    const maxPendingSamples = TARGET_RATE * 30 * selectedSources.length;

    const pendingTotal = () => Object.values(pendingSamples).reduce((sum, count) => sum + count, 0);
    const inFlightTotal = () => Object.values(inFlight).reduce((sum, frames) => sum + frames.size, 0);
    const inFlightSamplesTotal = () => Object.values(inFlight).reduce(
      (sum, frames) => sum + [...frames.values()].reduce((subtotal, frame) => subtotal + frame.samples.length, 0), 0,
    );

    /** The connection works again: the next loss gets its own 30 s. */
    const reconnected = () => {
      if (!reconnecting) return;
      reconnecting = false;
      reconnectAttempts = 0;
      reconnectStartedAt = 0;
      setState((current) => current.notice === RECONNECTED ? { ...current, notice: null } : current);
    };

    const setSourceLevel = (source: string, level: number, frame = false) => {
      setState((current) => ({
        ...current, level, levels: { ...current.levels, [source]: level },
        ...(frame ? { frameLevels: { ...current.frameLevels, [source]: level } } : {}),
      }));
    };

    const sendFrame = (source: string, frame: PendingFrame) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const isNewSequence = frame.sequence === undefined;
      const sequence = frame.sequence ?? observedSequences[source];
      const timestamp = frame.timestamp ?? sentSamples[source] / TARGET_RATE;
      const tracked: InFlightFrame = { ...frame, sequence, timestamp };
      observedSequences[source] = Math.max(observedSequences[source], sequence + 1);
      socket.send(JSON.stringify({
        type: "audio", source_id: source, sequence, timestamp_s: timestamp,
        sample_rate: TARGET_RATE, ...(captureEpoch ? { capture_epoch: captureEpoch } : {}),
      }));
      const bytes = tracked.samples.buffer.slice(
        tracked.samples.byteOffset, tracked.samples.byteOffset + tracked.samples.byteLength,
      );
      socket.send(bytes);
      if (isNewSequence) sentSamples[source] += tracked.samples.length;
      inFlight[source].set(sequence, tracked);
    };

    const flush = () => {
      if (!serverCaptureReady || socket.readyState !== WebSocket.OPEN) return;
      for (const source of selectedSources) {
        while (inFlight[source].size < 2 && pending[source].length) {
          const frame = pending[source].shift();
          if (frame) {
            pendingSamples[source] -= frame.samples.length;
            sendFrame(source, frame);
          }
        }
      }
      reportSourceFailures();
      finishStop();
    };

    const finishStop = () => {
      if (!stopping || !captureStopped || stopSent || inFlightTotal() || pendingTotal()
          || Object.keys(sourceFailures).length) return;
      if (socket.readyState !== WebSocket.OPEN) return;
      stopSent = true;
      socket.send(JSON.stringify({
        type: "stop", last_sequences: observedSequences,
        ...(captureEpoch ? { capture_epoch: captureEpoch } : {}),
      }));
    };

    function reportSourceFailures() {
      if (socket.readyState !== WebSocket.OPEN) return;
      for (const [source, failure] of Object.entries(sourceFailures)) {
        if (pendingSamples[source] || inFlight[source].size || inFlightSourceFailures.has(source)) continue;
        socket.send(JSON.stringify({
          type: "source_failure", source_id: source, ...failure,
          ...(captureEpoch ? { capture_epoch: captureEpoch } : {}),
        }));
        inFlightSourceFailures.add(source);
      }
    }

    const queueSourceFailure = (source: string, message: string, timestamp?: number) => {
      if (captureStopped || stopSent || finished.current
          || !selectedSources.includes(source as MeetingAudioSource) || failedSources.has(source)) return;
      const elapsed = gate.at(typeof timestamp === "number" && Number.isFinite(timestamp)
        ? Math.max(0, timestamp)
        : Math.max(0, (Date.now() - captureStartedAt) / 1000));
      failedSources.add(source);
      sourceFailures[source] = { timestamp_s: elapsed, message: message.slice(0, 512) };
      const sourceLabel = source === "system" ? "System audio" : "Microphone";
      const remainingSources = selectedSources.filter((selected) => !failedSources.has(selected));
      setState((current) => ({
        ...current,
        sourceLabels: { ...current.sourceLabels, [source]: `${sourceLabel} (stopped)` },
        ...(!remainingSources.length
          ? { notice: `${sourceLabel} stopped: ${message}. No selected audio sources remain; stopping recording.` }
          : stopping
            ? { notice: `${sourceLabel} stopped during shutdown: ${message}. The saved recording will report the gap.` }
            : { sourceStopped: { title: `${sourceLabel} stopped`, text: `${sentence(message)} The recording goes on without it.` } }),
      }));
      flush();
      if (remainingSources.length === 0 && !stopping) void requestStop();
    };

    const enqueue = (source: string, frame: PendingFrame) => {
      if (captureStopped || stopSent || finished.current || !pending[source] || failedSources.has(source)) return;
      if (frame.sequence !== undefined) observedSequences[source] = Math.max(observedSequences[source], frame.sequence + 1);
      pending[source].push(frame);
      pendingSamples[source] += frame.samples.length;
      if (pendingTotal() + inFlightSamplesTotal() > maxPendingSamples) {
        setState((current) => ({ ...current, notice: "Audio saving fell behind. Stopping capture; any missing audio will be marked as a gap." }));
        void requestStop();
        return;
      }
      flush();
    };

    async function requestStop() {
      if (stopping || !ready.current) return;
      stopping = true;
      setState((current) => ({ ...current, ready: false, stopping: true }));
      try {
        if (nativeStartPromise) await nativeStartPromise;
        if (nativeCaptureActive.current) {
          await nativeBridge.stopMeetingCapture();
          nativeCaptureActive.current = false;
        }
      } catch (error) {
        setState((current) => ({ ...current, notice: `Native audio capture could not stop cleanly: ${(error as Error).message}. Saved audio is preserved.` }));
        nativeCaptureActive.current = false;
        void nativeBridge.cancelMeetingCapture().catch(() => {});
        onInterrupted?.();
        socket.close();
        return;
      }
      captureStopped = true;
      flush();
      finishStop();
    }

    const handleMeetingEvent: EventListener = (event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail !== "object") return;
      if (detail.type === "meter" && typeof detail.source_id === "string" && typeof detail.level === "number") {
        setSourceLevel(detail.source_id, gate.paused ? 0 : detail.level);
      } else if (detail.type === "source_error" && typeof detail.source_id === "string" && typeof detail.message === "string") {
        queueSourceFailure(detail.source_id, detail.message,
          typeof detail.timestamp_s === "number" ? detail.timestamp_s : undefined);
      } else if (detail.type === "frame" && typeof detail.source_id === "string"
        && typeof detail.sequence === "number" && typeof detail.timestamp_s === "number"
        && typeof detail.pcm_base64 === "string") {
        try {
          const binary = atob(detail.pcm_base64);
          if (!binary.length || binary.length > SEND_SAMPLES * 4 || binary.length % 4) throw new Error("Malformed PCM frame.");
          const view = new DataView(new ArrayBuffer(binary.length));
          for (let index = 0; index < binary.length; index++) view.setUint8(index, binary.charCodeAt(index));
          const samples = new Float32Array(binary.length / 4);
          for (let index = 0; index < samples.length; index++) samples[index] = view.getFloat32(index * 4, true);
          const kept = gate.frame(detail.source_id, detail.sequence, detail.timestamp_s, samples, Date.now());
          if (typeof detail.level === "number") setSourceLevel(detail.source_id, gate.paused ? 0 : detail.level, !gate.paused);
          if (kept) enqueue(detail.source_id, kept);
        } catch (error) {
          setState((current) => ({ ...current, notice: `Native audio frame was invalid: ${(error as Error).message}` }));
          void requestStop();
        }
      }
    };
    meetingEventListener.current = handleMeetingEvent;
    window.addEventListener("parello:meeting-event", handleMeetingEvent);

    finished.current = false;
    interruptionNotified.current = false;

    const abandonToRecovery = (notice?: string) => {
      if (sessionId.current && !interruptionNotified.current) {
        interruptionNotified.current = true;
        onInterrupted?.();
      }
      teardown();
      if (notice) setState({ ...IDLE, notice });
    };

    const scheduleReconnect = () => {
      if (!sessionId.current || finished.current) {
        if (ready.current && !interruptionNotified.current) {
          interruptionNotified.current = true;
          onInterrupted?.();
        }
        teardown();
        return;
      }
      const maxReconnectMs = 30_000;
      if (!reconnectStartedAt) reconnectStartedAt = Date.now();
      const elapsed = Date.now() - reconnectStartedAt;
      if (elapsed >= maxReconnectMs) {
        abandonToRecovery("The connection could not be restored. Previously saved audio is available to recover.");
        return;
      }
      const delays = [500, 1_000, 2_000, 4_000, 5_000];
      const delay = Math.min(delays[Math.min(reconnectAttempts, delays.length - 1)], maxReconnectMs - elapsed);
      reconnectAttempts++;
      reconnecting = true;
      setState((current) => ({ ...current, notice: "Connection lost. Reconnecting to the saved meeting…" }));
      reconnectTimer.current = window.setTimeout(() => {
        reconnectTimer.current = null;
        if (sessionId.current) connectSocket(sessionId.current);
      }, delay);
    };

    function connectSocket(resumeSessionId?: string) {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const nextSocket = new WebSocket(`${proto}//${window.location.host}/api/live`);
      nextSocket.binaryType = "arraybuffer";
      socket = nextSocket;
      ws.current = nextSocket;
      if (connectTimeout.current !== null) window.clearTimeout(connectTimeout.current);
      connectTimeout.current = window.setTimeout(() => {
        if (ws.current === nextSocket && !serverCaptureReady) nextSocket.close();
      }, 10_000);

      nextSocket.onopen = () => {
        if (ws.current !== nextSocket) return;
        const sources = selectedSources.map((id) => ({
          id,
          label: id === "system" ? "System audio" : "Microphone",
          sample_rate: TARGET_RATE,
          device: id === "microphone" ? (options.deviceID || null) : null,
        }));
        const startMessage: Record<string, unknown> = {
          type: "start", protocol: 2, sample_rate: TARGET_RATE, channels: 1,
          device: null, client_sample_rate: TARGET_RATE,
          sources, language: options.language,
        };
        if (resumeSessionId) startMessage.resume_session_id = resumeSessionId;
        nextSocket.send(JSON.stringify(startMessage));
      };

      nextSocket.onmessage = (ev: MessageEvent<string>) => {
        if (ws.current !== nextSocket) return;
        let msg: LiveMessage;
        try { msg = JSON.parse(ev.data) as LiveMessage; }
        catch { setState((current) => ({ ...current, notice: "The local transcription service returned an invalid message." })); return; }
        if (msg.type === "downloading") {
          setState((s) => ({
            ...s,
            modelTag: (msg.model || "").split("/").pop() || "",
            notice: `Downloading the live model${msg.size ? ` (${msg.size})` : ""}… this happens once.`,
          }));
        } else if (msg.type === "capture_ready") {
          if (connectTimeout.current !== null) window.clearTimeout(connectTimeout.current);
          connectTimeout.current = null;
          sessionId.current = msg.session_id;
          if (msg.protocol >= 2 && !msg.capture_epoch) {
            abandonToRecovery();
            return;
          }
          captureEpoch = msg.capture_epoch || "";
          if (msg.resumed && stopping) stopSent = false;
          for (const source of msg.failed_sources || []) {
            if (!selectedSources.includes(source as MeetingAudioSource)) continue;
            failedSources.add(source);
            delete sourceFailures[source];
            inFlightSourceFailures.delete(source);
          }
          const activeCaptureSources = selectedSources.filter((source) => !failedSources.has(source));
          const nextSequences = msg.next_sequences || {};
          for (const source of selectedSources) {
            const next = Number.isInteger(nextSequences[source]) ? nextSequences[source] : 0;
            if (msg.resumed) {
              const replay = replayUnacknowledgedFrames(inFlight[source], next);
              pending[source].unshift(...replay);
              pendingSamples[source] += replay.reduce((sum, frame) => sum + frame.samples.length, 0);
            }
            observedSequences[source] = next;
            for (const frame of pending[source]) {
              if (frame.sequence !== undefined) {
                observedSequences[source] = Math.max(observedSequences[source], frame.sequence + 1);
              }
            }
          }
          serverCaptureReady = true;
          const canCapture = !(stopping && captureStopped);
          ready.current = canCapture;
          captureStartedAt ||= Date.now();
          // Read now: `reconnecting` can change before React runs the update.
          const notice = reconnecting ? RECONNECTED
            : failedSources.size ? "Continuing without previously failed audio sources."
              : "Saving audio locally; live transcription will catch up when local processing is available…";
          setState((s) => ({
            ...s, ready: canCapture, saved: true, startedAt: s.startedAt || Date.now(),
            sourceLabels: Object.fromEntries(selectedSources.map((source) => [
              source,
              `${source === "system" ? "System audio" : "Microphone"}${failedSources.has(source) ? " (stopped)" : ""}`,
            ])),
            notice,
          }));
          // While paused no audio is sent, so no ack would say that the connection is back. A Stop keeps its one limit.
          if (msg.resumed && !stopping && !inFlightTotal() && !pendingTotal() && !Object.keys(sourceFailures).length) reconnected();
          if (stopping && captureStopped) {
            flush();
          } else if (!activeCaptureSources.length) {
            if (!stopping) void requestStop();
            flush();
          } else {
            if (!nativeStartPromise) {
              gate.start(Date.now());
              nativeStartPromise = nativeBridge.startMeetingCapture(activeCaptureSources, options.deviceID);
            }
            if (nativeCaptureActive.current) flush();
            else void nativeStartPromise.then(({ sources }) => {
              nativeCaptureActive.current = true;
              if (sources && activeCaptureSources.includes("system") && !sources.includes("system")) {
                queueSourceFailure("system", "macOS hasn’t allowed it.", 0);
                // The lasting message on the panel replaces the passing notice.
                setState((s) => ({ ...s, microphoneOnly: true, sourceStopped: undefined, notice: null }));
              }
              flush();
            }).catch((error: unknown) => {
              const message = `Could not start meeting audio capture: ${(error as Error).message}. Check the selected microphone and macOS microphone permission, then try again.`;
              teardown();
              setState({ ...IDLE, notice: message });
              onInterrupted?.();
            });
          }
        } else if (msg.type === "ready") {
          setState((s) => ({
            ...s, transcriptionReady: true,
            notice: reconnecting ? RECONNECTED : null,
            modelTag: `${msg.backend} · ${(msg.model || "").split("/").pop()}`,
          }));
        } else if (msg.type === "partial") {
          const segments = applyLiveSegmentDelta(
            segmentsBuffer.current,
            msg.replace_from ?? segmentsBuffer.current.length,
            msg.segments || [],
          );
          segmentsBuffer.current = segments;
          setState((s) => ({
            ...s,
            segments,
            segmentRevision: s.segmentRevision + 1,
            lagSeconds: typeof msg.lag_seconds === "number" ? msg.lag_seconds : null,
            notice: null,
          }));
        } else if (msg.type === "ack") {
          if (captureEpoch && msg.capture_epoch !== captureEpoch) return;
          inFlight[msg.source_id]?.delete(msg.sequence);
          reconnected();
          flush();
          finishStop();
        } else if (msg.type === "source_failure_ack") {
          if (captureEpoch && msg.capture_epoch !== captureEpoch) return;
          delete sourceFailures[msg.source_id];
          inFlightSourceFailures.delete(msg.source_id);
          reconnected();
          flush();
          finishStop();
        } else if (msg.type === "busy") {
          const notice = explainBusyMessage(msg.message);
          if (reconnecting && sessionId.current) {
            setState((current) => ({ ...current, notice: "The saved meeting is still closing on the service. Retrying the connection…" }));
            nextSocket.onclose = null;
            ws.current = null;
            nextSocket.close();
            scheduleReconnect();
          } else if (sessionId.current) abandonToRecovery(`${notice} Previously saved audio is available to recover.`);
          else {
            teardown();
            setState({ ...IDLE, notice });
          }
        } else if (msg.type === "capture_error") {
          abandonToRecovery(`${msg.message} Previously saved audio is available to recover.`);
        } else if (msg.type === "error") {
          if (msg.capture_continues) {
            setState((s) => ({ ...s, notice: `${msg.message} Audio is being saved locally.` }));
          } else if (reconnecting && sessionId.current) {
            abandonToRecovery();
          } else if (ready.current) {
            setState((s) => ({ ...s, transcriptionReady: false, notice: `${msg.message} Saved audio is preserved.` }));
          } else {
            teardown();
            setState({ ...IDLE, notice: msg.message });
          }
        } else if (msg.type === "job") {
          finished.current = true;
          ready.current = false;
          teardown();
          onJob(msg);
        }
      };

      nextSocket.onclose = (event: CloseEvent) => {
        if (ws.current !== nextSocket) return;
        const failedBeforeCaptureReady = !serverCaptureReady;
        ws.current = null;
        serverCaptureReady = false;
        inFlightSourceFailures.clear();
        if (finished.current) {
          teardown();
          return;
        }
        if (!sessionId.current) {
          teardown();
          if (failedBeforeCaptureReady) {
            setState({
              ...IDLE,
              notice: `Recording could not start because the local connection closed before capture was ready (WebSocket code ${event.code}). Try again; if this keeps happening, restart Parello.`,
            });
          }
          return;
        }
        scheduleReconnect();
      };
    }

    connectSocket();

    stopRequest.current = () => { void requestStop(); };
    pauseRequest.current = {
      pause: () => {
        if (!ready.current || stopping || gate.paused) return;
        const now = Date.now();
        gate.pause(now);
        setState((s) => ({ ...s, pausedAt: now, level: 0, levels: {} }));
      },
      resume: () => {
        if (!ready.current || stopping || !gate.paused) return;
        const now = Date.now();
        gate.resume(now);
        setState((s) => ({ ...s, startedAt: s.startedAt + (now - (s.pausedAt ?? now)), pausedAt: null }));
      },
    };
  }, [onInterrupted, onJob, teardown]);

  const stop = useCallback(() => {
    stopRequest.current?.();
  }, []);

  const pause = useCallback(() => { pauseRequest.current?.pause(); }, []);
  const resume = useCallback(() => { pauseRequest.current?.resume(); }, []);

  return { live: state, start, stop, pause, resume };
}
