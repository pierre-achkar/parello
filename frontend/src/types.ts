/** Shapes the API actually returns. Mirrors `backend/parello/api/` -- when a
 *  route changes, this file is the one place the UI has to follow it to. */

export type Mode = "transcribe" | "diarize" | "both";
export type MeetingAudioSource = "microphone" | "system";

export type JobStatus =
  | "queued" | "running" | "done" | "error" | "cancelled" | "interrupted";

export interface OutputFile {
  name: string;
  label: string;
  rank: number;
  size: number;
}

export interface Job {
  id: string;
  filename: string;
  title?: string | null;
  mode: Mode;
  language: string;
  detected_language: string | null;
  transcript_language: string | null;
  num_speakers: number | null;
  status: JobStatus;
  stage: string;
  stage_label: string;
  indeterminate: boolean;
  error: string | null;
  speaker_labels_failed?: boolean;
  no_speech?: boolean;
  speaker_labels_pending?: boolean;
  duration: number | null;
  speakers: string[];
  created_at: number;
  /** Epoch seconds when a live recording started. */
  recorded_at?: number | null;
  elapsed: number;
  eta: number | null;
  progress: number;
  outputs: OutputFile[];
  cancellable: boolean;
  retryable?: boolean;
  retry_of?: string | null;
  /** Epoch seconds when the retention setting deleted the audio. */
  audio_deleted_at?: number | null;
  brief_generating: boolean;
  polish_generating?: boolean;
  origin: "upload" | "live";
  asr_backend: string | null;
  asr_model: string | null;
  diarization_model: string | null;
  live_backend: string | null;
  live_model: string | null;
  capture?: {
    recovered?: boolean;
    journal_id?: string;
    gaps?: CaptureGap[];
  } | null;
  log?: string[];
}

export interface CaptureGap {
  source_id?: string;
  from_sequence?: number;
  to_sequence?: number;
  after_sequence?: number | null;
  before_sequence?: number;
  timestamp_s?: number;
  from_timestamp_s?: number;
  to_timestamp_s?: number;
  duration_seconds?: number;
  reason?: string;
  message?: string;
}

export interface Language {
  code: string;
  label: string;
}

export interface Capabilities {
  version: string;
  asr_backend: string | null;
  asr_error: string | null;
  asr_model: string | null;
  asr_cached: boolean;
  diarization_available: boolean;
  diarization_error: string | null;
  diarization_model: string;
  diarization_cached: boolean;
  languages: Language[];
  audio_extensions: string[];
  live: {
    available: boolean;
    error: string | null;
    backend: string | null;
    model: string;
    cached: boolean;
  };
  dictation_stt: {
    profiles: Array<{
      backend: string;
      model: string;
      available: boolean;
      cached: boolean;
      partials: boolean;
      languages: string[] | null;
    }>;
  };
  llm: {
    local: { available: boolean; model: string; context_length: number | null; error: string | null };
  };
}

export interface Settings {
  output_folder?: string;
  /** Read-only: the chosen folder was moved or deleted. */
  output_folder_missing?: boolean;
  mode: Mode;
  language: string;
  /** Language of live recordings; `language` is for files. */
  live_language?: string;
  /** Up to 3 language codes, most recent first, shared by both pickers. */
  recent_languages?: string[];
  num_speakers: number | null;
  min_speakers: number | null;
  max_speakers: number | null;
  speaker_names: string;
  initial_prompt: string;
  timestamps: boolean;
  /** Per-role speech model: "" = Recommended, a catalog id, or "family:owner/name" for a custom model. */
  final_model?: string;
  live_model?: string;
  llm_local_model: string;
  /** Remind the user to tell participants when a meeting recording starts. */
  recording_reminder: boolean;
  /** Show the menu bar recording indicator while a meeting records. */
  recording_indicator: boolean;
  /** Offer to record in the Flow Bar when a call app starts using the microphone. */
  meeting_suggestion: boolean;
  /** Home offers speaker labels until the user says "Not now". */
  speaker_labels_hint: boolean;
  /** What happens when a recording has no speech for 10 minutes. */
  quiet_stop: "stop" | "ask" | "off";
  /** What a meeting recording captures, as last chosen on Transcribe. */
  meeting_sources?: MeetingAudioSource[];
  /** What happens to recording audio once transcripts are final. Transcripts are always kept. */
  audio_retention: "keep" | "30d" | "after_final";
  /** What Home greets the user with; "" = no name. */
  display_name: string;
  /** Last brief template picked in the Brief tab. */
  brief_template: string;
  /** "auto" writes the brief in the meeting's language. */
  brief_language: "auto" | "en" | "de";
}

// --- meeting brief -----------------------------------------------------
// Mirrors backend/parello/llm/brief.py's record shape.

export interface BriefMeeting {
  title: string;
  date: string;
  time: string;
  participants: string[];
  diarized: boolean;
  location: string | null;
  purpose: string | null;
  absent: string[];
}

export interface BriefTopic {
  title: string;
  discussion: string[];
  outcome: string[];
}

export interface BriefDecision {
  id: string;
  decision: string;
  rationale: string;
  status: "Final" | "Tentative";
}

export interface BriefAction {
  id: string;
  action: string;
  owner: string | null;
  due_date: string | null;
  status: string;
}

/** A task in a template's section. */
export interface BriefTask {
  text: string;
  owner: string | null;
  due: string | null;
}

export interface BriefRisk {
  id: string;
  question: string;
  owner: string | null;
  follow_up: string | null;
}

export interface BriefNextMeeting {
  date: string | null;
  purpose: string | null;
  expected_inputs: string[];
}

export interface BriefTemplate {
  id: string;
  name: string;
  prompt: string;
  builtin: boolean;
  /** Built-ins only: what "Restore default" puts back, and whether it was changed. */
  default_name?: string;
  default_prompt?: string;
  edited?: boolean;
}

export interface Brief {
  schema: string;
  /** Present on `brief/sections-v1` records only; the protocol fields below are then empty. */
  template?: { id: string; name: string };
  sections?: { title: string; items: string[]; tasks?: BriefTask[] }[];
  /** Ticked tasks: "<section index>:<task index>", or "actions:<index>" for the protocol. */
  done?: string[];
  /** The language choice it was written with; missing on older briefs. */
  language?: string;
  generated_at: string;
  model: string | null;
  meeting: BriefMeeting;
  summary: string[];
  topics: BriefTopic[];
  decisions: BriefDecision[];
  actions: BriefAction[];
  risks: BriefRisk[];
  next_steps: string[];
  next_meeting: BriefNextMeeting;
  references: string[];
  transcript_source?: { job_id: string; sha256: string };
  source_status?: "current" | "stale" | "unknown";
}

export interface DictionaryEntry {
  id: string;
  term: string;
  expansion: string | null;
  starred: boolean;
}

export interface Snippet {
  id: string;
  trigger: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface Transform {
  id: string;
  name: string;
  prompt: string;
  is_builtin: boolean;
  /** Only on listed built-ins: differs from the default. */
  edited?: boolean;
}

export interface TransformList {
  transforms: Transform[];
  selected_transform_id: string;
}

export interface DictationCapabilities {
  stt: {
    status: "ready" | "unavailable";
    backend: string | null;
    model: string | null;
    cached: boolean;
    profile: "fast" | "accurate";
    language: string;
    language_compatible: boolean;
    partials: boolean;
    error: string | null;
  };
  cleanup: {
    status: "ready" | "unavailable";
    model: string;
    size_bytes: number | null;
    context_length: number | null;
    error: string | null;
    runtime?: "reachable" | "unreachable";
    model_status?: "installed" | "missing" | "unknown";
    latency_profile: {
      label: string;
      hardware: string;
      p95_ms: Record<string, number>;
      note: string;
    } | null;
    memory_profile: {
      label: string;
      hardware: string;
      combined_rss: string;
      note: string;
    } | null;
  };
}

export type MeetingModelRole = "live" | "final";
export type PreparationPhase =
  | "idle" | "connecting" | "downloading" | "checking" | "cancelling"
  | "cancelled" | "ready" | "failed";

/** Legacy dictation download fields plus the shared meeting preparation state. */
export interface ModelPreparation {
  status: "idle" | "downloading" | "ready" | "failed";
  backend: string | null;
  model: string | null;
  error: string | null;
  request_id?: string | null;
  role?: "dictation" | MeetingModelRole | null;
  revision?: string | null;
  phase?: PreparationPhase | null;
  downloaded_bytes?: number | null;
  total_bytes?: number | null;
  bytes_per_sec?: number | null;
}

export interface MeetingModelInfo {
  role: MeetingModelRole;
  backend: string | null;
  model: string | null;
  cached: boolean;
  preparation: ModelPreparation | null;
}

export interface MeetingModels {
  roles: MeetingModelInfo[];
}

export interface TranscriptLine {
  start: number;
  end: number;
  speaker: string | null;
  text: string;
  live_segment_ids?: string[];
  /** Position among the diarized utterances; only on final speaker transcripts. */
  index?: number;
}

export interface Transcript {
  kind: "diarized" | "plain" | "turns" | "live" | "draft" | "polished" | "none";
  lines: TranscriptLine[];
  speakers: string[];
  /** True once a speaker rename, merge or line change can be reset. */
  speaker_edits?: boolean;
  language?: string | null;
  file_name?: string;
}

export interface Insights {
  total_hours: number;
  jobs_done: number;
  jobs_transcript_only: number;
  jobs_with_speakers: number;
  avg_speed: number | null;
  origin: { live: number; upload: number };
  daily: { date: string; count: number }[];
  streak: { current: number; longest: number };
  week: {
    dictation_words: number;
    dictation_seconds: number;
    wpm: number | null;
    transcribed_hours: number;
    meetings: number;
    imports: number;
  };
  daily14: { date: string; dictation_words: number; transcribed_minutes: number }[];
}

export interface LiveRecovery {
  id: string;
  status: "interrupted" | "recording" | "unreadable";
  created_at?: string;
  error?: string;
  sources: Array<{
    id: string;
    label: string;
    committed_chunks: number;
    committed_samples: number;
    failed?: { reason: string; timestamp_s: number; message: string } | null;
    gaps: CaptureGap[];
  }>;
  gaps: CaptureGap[];
}

export interface LiveSegment {
  id: string;
  start: number | null;
  end: number | null;
  text: string;
  state: "provisional" | "committed";
}

/** Messages the /api/live socket sends back. */
export type LiveMessage =
  | { type: "downloading"; model: string; size?: string | null }
  | { type: "capture_ready"; session_id: string; source_ids: string[]; protocol: number;
      capture_epoch?: string; resumed?: boolean; next_sequences?: Record<string, number>; failed_sources?: string[] }
  | { type: "ack"; source_id: string; sequence: number; durable: true; capture_epoch?: string }
  | { type: "source_failure_ack"; source_id: string; capture_epoch?: string }
  | { type: "ready"; backend: string; model: string }
  | { type: "partial"; replace_from?: number; segments?: LiveSegment[]; chunk_sequence?: number;
      audio_processed_s?: number; capture_audio_s?: number; lag_seconds?: number }
  | { type: "busy"; message: string }
  | { type: "capture_error"; message: string; saved_sequences?: Record<string, number> }
  | { type: "error"; message: string; capture_continues?: boolean }
  | ({ type: "job" } & Job);

// --- model picker -------------------------------------------------
/** Rows on the Models page; "live" is only ever downloaded, never chosen. */
export type ModelRole = "dictation" | "meeting" | "local_ai";

export interface ModelOption {
  id: string;
  family: string;
  label: string;
  languages: string | null;
  /** Languages this model can transcribe, alphabetical by English name. */
  language_options?: Language[];
  size_bytes: number | null;
  size_label: string | null;
  custom: boolean;
  runtime_available: boolean;
  /** null for Ollama models, which are managed outside Parello. */
  ready: boolean | null;
  installed?: boolean | null;
  disk_warning: string | null;
  /** Local AI models only: how the model sits in this Mac's memory (an estimate). */
  fit?: LocalModelCheck["fit"] | null;
  license?: string | null;
  language_grades?: Record<string, { letter: string | null; label: string }>;
  capabilities?: { streaming?: boolean; translate?: boolean } | null;
  mac_speed?: { wait_s: number; machine: string; memory_gb?: number; clip_language?: string } | null;
}

export interface ModelRow {
  role: ModelRole;
  title: string;
  comparison_languages?: string[];
  /** `low_memory`: offered, but not called "Recommended" (little memory). */
  recommended: { model: string; reason: string; low_memory?: boolean };
  selected: { model: string; family: string; custom: boolean } | null;
  effective: { model: string; family: string | null };
  options: ModelOption[];
  ready: boolean | null;
  cleanup_enabled?: boolean;
  cleanup_mode?: "off" | "minimal" | "polished";
  /** Local AI row only: read-only Ollama status. */
  runtime?: "reachable" | "unreachable";
  model_status?: "installed" | "missing" | "unknown";
  status_error?: string | null;
  /** Meeting row only: the fixed live-draft model (Parakeet), shown read-only. */
  live_info?: {
    model: string; label: string; size_label: string | null; size_bytes: number | null;
    language_options?: Language[];
    runtime_available: boolean; ready: boolean; disk_warning: string | null;
  };
}

export interface LocalModelTest { ok: boolean; model: string; elapsed_ms: number; message: string }

export interface LocalModelCheck {
  model: string; installed: boolean; size_bytes: number | null; need_gb: number | null;
  memory_gb: number | null; free_disk_gb: number | null;
  fit: "fits" | "tight" | "too_large" | "unknown"; disk: "ok" | "insufficient" | "unknown";
  ollama: "running" | "not_running"; can_download: boolean; message: string;
}

export interface LocalModelInstall {
  state: "idle" | "downloading" | "loading" | "cancelling" | "ready" | "failed" | "cancelled";
  model: string | null; completed: number; total: number; message: string;
}

export interface SpeakerPack {
  status: "missing" | "downloading" | "failed" | "ready";
}

export interface ModelsOverview {
  machine: { chip: string | null; memory_gb: number | null; free_disk_gb: number | null };
  roles: ModelRow[];
  operation: ModelPreparation;
  speaker_pack?: SpeakerPack;
  /** Set by PUT /api/models/meeting when the file language was reset to automatic. */
  language_reset?: boolean;
}
