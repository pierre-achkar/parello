/** Formatting shared across views. No JSX, no state -- pure string work. */

import type { DictationHistoryItem } from "./dictation/types";
import type { Capabilities, CaptureGap, Job, Settings } from "./types";

export const MODE_LABEL: Record<Job["mode"], string> = {
  transcribe: "Transcript",
  diarize: "Speakers",
  both: "Transcript + speakers",
};

const LANGUAGE_NAME: Record<string, string> = {
  de: "German", en: "English", "de+en": "German/English",
};

export function fmtSize(bytes: number): string {
  return bytes > 1048576
    ? `${(bytes / 1048576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function fmtDur(seconds: number | null | undefined): string {
  if (seconds == null) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(rest)}` : `${m}:${pad(rest)}`;
}

/** A message as a full sentence, so that another one can follow it. */
export const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Weekly transcribed time: minutes under an hour, so a short import never reads "0.0 h". */
export function fmtHours(hours: number): string {
  if (hours >= 1) return `${hours.toFixed(1)} h`;
  const minutes = Math.round(hours * 60);
  return hours > 0 && minutes === 0 ? "<1 min" : `${minutes} min`;
}

export function jobDisplayTitle(job: Job): string {
  return job.title?.trim() || job.filename;
}

/** The time a row shows: when a recording started, as in its name; when an import or a later version was added. */
export const shownAt = (job: Job): number => ((!job.retry_of && job.recorded_at) || job.created_at || 0) * 1000;

export function formatCaptureGap(gap: CaptureGap, sourceLabel?: string): string {
  const knownLabels: Record<string, string> = { microphone: "Microphone", system: "System audio" };
  const source = sourceLabel || knownLabels[gap.source_id || ""]
    || gap.source_id?.replace(/[_-]+/g, " ") || "Recording";
  if (gap.reason === "timestamp_gap"
      && gap.from_timestamp_s !== undefined && gap.to_timestamp_s !== undefined) {
    return gap.to_timestamp_s - gap.from_timestamp_s < 1
      ? `${source}: less than a second is missing at ${fmtDur(gap.from_timestamp_s)}`
      : `${source}: nothing was recorded from ${fmtDur(gap.from_timestamp_s)} to ${fmtDur(gap.to_timestamp_s)}`;
  }
  if (gap.reason === "timestamp_overlap" && gap.from_timestamp_s !== undefined) {
    return `${source}: part of the audio may be repeated at ${fmtDur(gap.from_timestamp_s)}`;
  }
  if (gap.reason === "source_failure") {
    const detail = gap.message ? `. ${gap.message}` : "";
    // Time 0: it never started.
    if (gap.timestamp_s === 0) return `${source}: not recorded${detail}`;
    return `${source}: stopped${gap.timestamp_s === undefined ? "" : ` at ${fmtDur(gap.timestamp_s)}`}${detail}`;
  }
  if (gap.reason === "storage_limit") {
    const when = gap.timestamp_s === undefined ? "" : ` at ${fmtDur(gap.timestamp_s)}`;
    return `${source}: stopped${when}. The recording reached its longest possible length; everything until then is saved.`;
  }
  if (gap.message) {
    return `${source}${gap.timestamp_s === undefined ? "" : ` at ${fmtDur(gap.timestamp_s)}`}: ${gap.message}`;
  }
  if (gap.from_sequence !== undefined && gap.to_sequence !== undefined) {
    const what = gap.reason === "checksum_mismatch" ? "could not be checked"
      : gap.reason === "unacknowledged" ? "may be missing"
      : "is missing";
    return `${source}: part of the audio ${what}`;
  }
  return `${source}: part of the audio may be missing${gap.timestamp_s === undefined ? "" : ` at ${fmtDur(gap.timestamp_s)}`}`;
}

/** A repo id is long and mostly boilerplate; the leaf is what identifies it. */
export const shortModel = (m: string | null | undefined): string =>
  (m || "").split("/").pop() || "";

/** Which models actually produced this result -- shown so a transcript is
 *  never anonymous about where it came from. */
export function provenanceLine(job: Job): string {
  const parts: string[] = [];
  if (job.origin === "live") {
    parts.push(`Heard live with ${shortModel(job.live_model) || job.live_backend || "an unknown model"}`);
    if (job.asr_model) parts.push(`transcribed with ${shortModel(job.asr_model)}`);
  } else if (job.asr_model) {
    parts.push(`Transcribed with ${shortModel(job.asr_model)}`);
  }
  if (job.diarization_model && !job.speaker_labels_failed) parts.push(`speakers with ${shortModel(job.diarization_model)}`);
  return parts.join(" · ");
}

/** The one-line summary under a job's filename. */
export function metaLine(job: Job): string {
  if (job.status === "running") return `${job.stage_label}…`;
  if (job.status === "queued") return "Waiting…";
  if (job.status === "error") return "Failed" + (job.error ? ` — ${job.error}` : "");
  if (job.status === "cancelled") return "Cancelled";
  const bits: string[] = [job.origin === "live" ? "Recorded live" : "Imported", MODE_LABEL[job.mode]];
  if (job.duration) bits.push(fmtDur(job.duration));
  if (job.speakers.length) {
    bits.push(`${job.speakers.length} speaker${job.speakers.length > 1 ? "s" : ""}`);
  }
  const lang = job.transcript_language ?? job.detected_language;
  if (lang) bits.push(LANGUAGE_NAME[lang] ?? lang.toUpperCase());
  return bits.filter(Boolean).join(" · ");
}

export const isActive = (job: Job): boolean =>
  job.status === "running" || job.status === "queued";

export const SPEECH_UNAVAILABLE = "Speech recognition isn’t available in this installation. Reinstall Parello.";

export function blockedReason(
  caps: Capabilities | null,
  settings: Settings | null,
): string | null {
  if (!caps || !settings) return null;
  if (!caps.asr_backend && settings.mode !== "diarize") {
    return caps.asr_error?.split("\n")[0] || SPEECH_UNAVAILABLE;
  }
  return null;
}

/** Why the Flow Bar cannot start a live recording, or null; mirrors the Record button's guards. */
export function liveRecordingBlockReason(caps: Capabilities | null, settings: Settings | null): string | null {
  if (!caps) return "Parello is still starting. Try again in a moment.";
  const blocked = blockedReason(caps, settings);
  if (blocked) return blocked;
  if (!caps.live.available) return SPEECH_UNAVAILABLE;
  if (caps.live.cached === false) return "Parello needs its speech model first. Open Parello to download it.";
  return null;
}

/** One entry per recording: versions made with "Transcribe again" share a
 *  recording through `retry_of`. Shows the newest finished version (else the
 *  newest attempt), newest recording first. Older versions stay in the Reader. */
export function latestPerRecording(jobs: Job[]): { job: Job; versions: number }[] {
  const root = new Map<string, string>(jobs.map((j) => [j.id, j.id]));
  const find = (id: string): string => {
    while (root.get(id) !== id) id = root.get(id)!;
    return id;
  };
  for (const j of jobs) {
    if (j.retry_of && root.has(j.retry_of)) root.set(find(j.id), find(j.retry_of));
  }
  const groups = new Map<string, Job[]>();
  for (const j of jobs) groups.set(find(j.id), [...(groups.get(find(j.id)) ?? []), j]);
  const newest = (list: Job[]) => list.reduce((a, b) => ((b.created_at || 0) > (a.created_at || 0) ? b : a));
  return [...groups.values()]
    .map((list) => {
      const done = list.filter((j) => j.status === "done");
      return { job: newest(done.length ? done : list), versions: list.length, latest: newest(list).created_at || 0 };
    })
    .sort((a, b) => b.latest - a.latest)
    .map(({ job, versions }) => ({ job, versions }));
}

export type Recency = "today" | "yesterday" | "older";
export const RECENCY_LABEL: Record<Recency, string> = { today: "Today", yesterday: "Yesterday", older: "Earlier" };

/** Which day group a timestamp (ms) falls in, by calendar day. */
export function recency(time: number, now = new Date()): Recency {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (time >= start.getTime()) return "today";
  start.setDate(start.getDate() - 1);
  return time >= start.getTime() ? "yesterday" : "older";
}

/** A date with its time, for a timestamp in ms. */
export const dateAndTime = (ms: number) => new Date(ms).toLocaleString(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

/** The prototype's "18 Dec", with the year when it is another one. */
export const olderDate = (time: number) => new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: new Date(time).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
}).format(time);

const calendarDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

/** "Today", "Yesterday" or the date, for a timestamp in ms. */
export function dayLabel(time: number): string {
  const when = recency(time);
  return when === "older" ? calendarDate.format(time) : RECENCY_LABEL[when];
}

export function durationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const whole = Math.round(seconds), h = Math.floor(whole / 3600), min = Math.floor(whole / 60) % 60, sec = whole % 60;
  const parts = h ? [[h, "h"], [min, "min"]] : [[min, "min"], [sec, "sec"]];
  return parts.filter(([n]) => n).map(([n, unit]) => `${n} ${unit}`).join(" ") || "0 sec";
}

export function pasteLabel(item: DictationHistoryItem): string {
  switch (item.paste_status) {
    case "verified": return "Inserted (verified)";
    case "dispatched": return "Pasted (not confirmed)";
    case "skipped": return "Not inserted";
    case "failed": return "Insertion failed";
    default: return "Outcome unavailable";
  }
}
