export const DICTATION_PROTOCOL_VERSION = 1 as const;

export const DICTATION_LIMITS = {
  sampleRate: 16_000,
  maxSamplesPerFrame: 16_000,
  maxQueuedSamples: 80_000,
  maxSessionSamples: 1_920_000,
  maxControlBytes: 65_536,
  maxResultEventBytes: 262_144,
  maxSequence: Number.MAX_SAFE_INTEGER,
} as const;

export const DICTATION_STATES = [
  "idle",
  "loading",
  "ready",
  "capturing",
  "transcribing",
  "cleaning",
  "inserting",
  "completed",
  "cancelled",
  "failed",
] as const;

export type DictationState = (typeof DICTATION_STATES)[number];
export type DictationCommandType = "start" | "stop" | "cancel";
// Wire sequence numbers are nonnegative safe integers so JavaScript preserves them exactly.
export type DictationSequence = number;
export type DictationServerEventType =
  | "loading"
  | "ready"
  | "partial"
  | "transcribing"
  | "cleaning"
  | "result"
  | "cancelled"
  | "error";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface JsonObject {
  [key: string]: JsonValue;
}

export interface CommandEnvelope<T extends DictationCommandType = DictationCommandType> {
  version: typeof DICTATION_PROTOCOL_VERSION;
  session_id: string;
  seq: DictationSequence;
  type: T;
  payload: JsonObject;
}

export type LanguageOutcome = "detected" | "explicit" | "unsupported" | "unknown";
export type ModelStatus = "loading" | "ready" | "missing" | "unsupported" | "failed";
export type CleanupMode = "off" | "minimal" | "polished";
export type CleanupStatus = "skipped" | "completed" | "failed" | "pending";
export type PasteStatus = "not_attempted" | "dispatched" | "verified" | "copied" | "failed";

export interface DictationHistoryItem {
  id: string;
  session_id: string;
  created_at: string;
  raw_text: string;
  final_text: string;
  language: string | null;
  backend: string | null;
  model_id: string | null;
  duration_s: number;
  timing_ms: Record<string, number | null>;
  cleanup_status: CleanupStatus;
  cleanup_model: string | null;
  cleanup_warning: string | null;
  cleanup_mode?: "minimal" | "polished" | null;
  /** The cleaned text, set only while the original is in use. */
  cleaned_text?: string | null;
  paste_status: "verified" | "dispatched" | "skipped" | "failed" | null;
  paste_reason: string | null;
  paste_at: string | null;
}

export interface DictationHistoryPage {
  items: DictationHistoryItem[];
  next_cursor: string | null;
  total: number;
}

export interface DictationPreferences {
  version: number;
  setup_version: number;
  setup_skipped: boolean;
  history_enabled: boolean;
  audio_retention: "never";
  language: string;
  stt_profile: "fast" | "accurate";
  cleanup_mode?: CleanupMode;
  /** Derived (mode is not "off"); kept for older callers. */
  cleanup_enabled: boolean;
  local_model: string;
}

export interface DictationResultPayload {
  raw_text: string;
  final_text: string;
  model_id: string;
  language: {
    status: LanguageOutcome;
    code: string | null;
  };
  timing_ms: {
    transcription: number;
    cleanup: number | null;
    total: number;
  };
  cleanup_status: CleanupStatus;
}

export type ServerEventEnvelope<T extends DictationServerEventType = DictationServerEventType> = T extends DictationServerEventType
  ? {
  version: typeof DICTATION_PROTOCOL_VERSION;
  session_id: string;
  seq: DictationSequence;
  type: T;
  payload: T extends "result" ? DictationResultPayload : JsonObject;
    }
  : never;

export type NativePermissionStatus = "granted" | "denied" | "not_determined" | "restricted" | "not_required" | "unavailable";
export type AppearanceMode = "system" | "light" | "dark";
export type FlowBarEdge = "bottom" | "top" | "left" | "right";
export type NativeMeetingState =
  | { state: "idle" | "stopping"; suggestion?: boolean }
  | { state: "recording"; startedAt?: number; reminder?: boolean; indicator?: boolean; suggestion?: boolean;
      /** Nothing is being saved right now. */
      paused?: boolean;
      /** No speech for 2 minutes; `stopsAt` is the epoch ms deadline, absent when only asking. */
      quiet?: { stopsAt?: number } }
  | { state: "error"; message: string };

export interface NativeAudioDevice {
  id: string;
  name: string;
}

export interface NativeWorkspaceSnapshot {
  permissions: {
    microphone: NativePermissionStatus;
    accessibility: NativePermissionStatus;
    input_monitoring: NativePermissionStatus;
  };
  shortcuts: { key: string; label?: string; running: boolean; error?: string | null };
  audio_devices: NativeAudioDevice[];
  selected_audio_device_id: string | null;
  appearance_mode?: AppearanceMode;
  flow_bar_edge?: FlowBarEdge;
  app_version?: string;
  app_build?: string;
}

export type UpdateCheckResult = { status: "started" | "unconfigured" };
export type AutoUpdateState = { configured: boolean; enabled: boolean };

/** A place in the page, in CSS pixels. */
export type Box = { x: number; y: number; width: number; height: number };

export type NativeBridgeAction =
  | { type: "snapshot" }
  | { type: "permissions.request"; permission: "microphone" | "input_monitoring" }
  | { type: "settings.open"; section: "microphone" | "accessibility" | "input_monitoring" | "keyboard" | "system_audio" }
  | { type: "shortcuts.update"; key: string }
  | { type: "shortcuts.retry" }
  | { type: "notify.ready"; what: "local-ai" | "speech" }
  | { type: "audio-device.update"; deviceID: string | null }
  | { type: "appearance.update"; mode: AppearanceMode }
  | { type: "flowbar.position.update"; edge: FlowBarEdge }
  | { type: "flowbar.show"; active: boolean }
  | { type: "dictation.available"; active: boolean }
  | ({ type: "meeting.state" } & NativeMeetingState)
  | { type: "file.reveal"; jobID: string; name: string }
  | { type: "folder.reveal"; jobID?: string }
  | { type: "output-folder.choose" }
  | { type: "update.check" }
  | { type: "update.auto"; enabled?: boolean }
  | { type: "practice.arm" | "practice.disarm"; armId: string }
  | { type: "practice.scope"; active: boolean }
  | { type: "meeting.capture.start"; sources: Array<"microphone" | "system">; deviceID: string | null }
  | { type: "meeting.capture.stop" }
  | { type: "meeting.capture.cancel" }
  | { type: "call.check" };

// Dictation commands/events use the authenticated native URLSession transport.
// PCM stays a binary URLSession frame and never enters the WKWebView message bridge.
export type DictationSocketControl = CommandEnvelope | ServerEventEnvelope;
