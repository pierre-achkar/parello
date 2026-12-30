import { describe, expect, it } from "vitest";
import { blockedReason, dateAndTime, durationLabel, fmtHours, formatCaptureGap, liveRecordingBlockReason, latestPerRecording, recency, sentence, shownAt } from "./format";
import type { Job } from "./types";

const job = (id: string, created_at: number, status: Job["status"], retry_of: string | null = null) =>
  ({ id, created_at, status, retry_of } as unknown as Job);

describe("latestPerRecording", () => {
  it("shows one row per recording: the newest finished version, newest recording first", () => {
    const rows = latestPerRecording([
      job("a1", 1, "done"),
      job("a2", 5, "done", "a1"),
      job("a3", 6, "error", "a2"),     // newest attempt failed: keep showing a2
      job("b1", 4, "done"),
      job("c1", 3, "error"),           // never finished: show the attempt
    ]);
    expect(rows.map((r) => [r.job.id, r.versions])).toEqual([["a2", 3], ["b1", 1], ["c1", 1]]);
  });
});

it("shows a recording at the time it started, and an import or a later version at the time it was added", () => {
  const at = (changes: Partial<Job>) => shownAt({ ...job("a", 7200, "done"), ...changes });
  expect(at({ recorded_at: 3600 })).toBe(3_600_000);
  expect(at({ recorded_at: null })).toBe(7_200_000);
  expect(at({ recorded_at: 3600, retry_of: "b" })).toBe(7_200_000);
});

describe("fmtHours", () => {
  it("shows minutes under an hour and hours from one hour", () => {
    expect([0, 0.004, 1 / 60, 65 / 3600, 0.5, 1, 2.46].map(fmtHours))
      .toEqual(["0 min", "<1 min", "1 min", "1 min", "30 min", "1.0 h", "2.5 h"]);
  });
});

it("says a length in seconds and minutes, and from one hour in hours and minutes", () => {
  expect([9, 59.6, 90, 119.6, 3599.7, 3600, 6769, 7200].map(durationLabel))
    .toEqual(["9 sec", "1 min", "1 min 30 sec", "2 min", "1 h", "1 h", "1 h 52 min", "2 h"]);
});

it("groups by calendar day, not by 24 hours", () => {
  const now = new Date(2026, 11, 21, 0, 30);
  expect(recency(new Date(2026, 11, 21, 0, 5).getTime(), now)).toBe("today");
  expect(recency(new Date(2026, 11, 20, 23, 55).getTime(), now)).toBe("yesterday");
  expect(recency(new Date(2026, 11, 19, 23, 59).getTime(), now)).toBe("older");
  expect(recency(Number.NaN, now)).toBe("older");
});

it("says that a source which never started was not recorded", () => {
  const gap = { source_id: "system", reason: "source_failure", message: "macOS hasn’t allowed it." };
  expect(formatCaptureGap({ ...gap, timestamp_s: 0 })).toBe("System audio: not recorded. macOS hasn’t allowed it.");
  expect(formatCaptureGap({ ...gap, timestamp_s: 75 })).toBe("System audio: stopped at 1:15. macOS hasn’t allowed it.");
});

it("ends a message with one full stop, so that another sentence can follow", () => {
  expect(["Gone", "Gone.", "Gone? ", "Wait…"].map(sentence)).toEqual(["Gone.", "Gone.", "Gone?", "Wait…"]);
});

it("says where audio is missing in plain words", () => {
  const at = { source_id: "microphone", from_timestamp_s: 723, to_timestamp_s: 725 };
  expect(formatCaptureGap({ ...at, reason: "timestamp_gap" })).toBe("Microphone: nothing was recorded from 12:03 to 12:05");
  expect(formatCaptureGap({ ...at, reason: "timestamp_gap", to_timestamp_s: 723.1 })).toBe("Microphone: less than a second is missing at 12:03");
  expect(formatCaptureGap({ ...at, reason: "timestamp_overlap" })).toBe("Microphone: part of the audio may be repeated at 12:03");
  const full = "The recording reached its longest possible length; everything until then is saved.";
  expect(formatCaptureGap({ reason: "storage_limit", timestamp_s: 11520, message: "Disk limit." })).toBe(`Recording: stopped at 3:12:00. ${full}`);
  expect(formatCaptureGap({ reason: "storage_limit" })).toBe(`Recording: stopped. ${full}`);
  expect(formatCaptureGap({ reason: "other", timestamp_s: 192, message: "Gone." })).toBe("Recording at 3:12: Gone.");
  expect(formatCaptureGap({ reason: "other", message: "Gone." })).toBe("Recording: Gone.");
  expect(formatCaptureGap({ reason: "other", timestamp_s: 192 })).toBe("Recording: part of the audio may be missing at 3:12");
  expect(formatCaptureGap({ reason: "other" })).toBe("Recording: part of the audio may be missing");
  expect(["checksum_mismatch", "unacknowledged", "missing"].map((reason) => formatCaptureGap({ reason, from_sequence: 1, to_sequence: 2 })))
    .toEqual(["could not be checked", "may be missing", "is missing"].map((end) => `Recording: part of the audio ${end}`));
});

it("writes a date with its time", () => {
  expect(dateAndTime(new Date(2026, 11, 21, 14, 5).getTime())).toMatch(/2026.*05/);
});

it("says why a recording cannot start", () => {
  const ok = { asr_backend: "parakeet", live: { available: true, cached: true } } as never;
  const unavailable = "Speech recognition isn’t available in this installation. Reinstall Parello.";
  expect(liveRecordingBlockReason(null, null)).toBe("Parello is still starting. Try again in a moment.");
  expect(blockedReason({ asr_backend: null } as never, {} as never)).toBe(unavailable);
  expect(liveRecordingBlockReason({ live: { available: false } } as never, {} as never)).toBe(unavailable);
  expect(liveRecordingBlockReason({ asr_backend: "parakeet", live: { available: true, cached: false } } as never, {} as never))
    .toBe("Parello needs its speech model first. Open Parello to download it.");
  expect(liveRecordingBlockReason(ok, {} as never)).toBeNull();
});
