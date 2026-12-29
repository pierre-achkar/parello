import { describe, expect, it } from "vitest";
import { fmtHours, formatCaptureGap, latestPerRecording, recency, sentence, shownAt } from "./format";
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

it("groups by calendar day, not by 24 hours", () => {
  const now = new Date(2026, 11, 21, 0, 30);
  expect(recency(new Date(2026, 11, 21, 0, 5).getTime(), now)).toBe("today");
  expect(recency(new Date(2026, 11, 20, 23, 55).getTime(), now)).toBe("yesterday");
  expect(recency(new Date(2026, 11, 19, 23, 59).getTime(), now)).toBe("older");
  expect(recency(Number.NaN, now)).toBe("older");
});

it("says that a source which never started was not recorded", () => {
  const gap = { source_id: "system", reason: "source_failure", message: "macOS hasn’t allowed it." };
  expect(formatCaptureGap({ ...gap, timestamp_s: 0 })).toBe("System audio: not recorded — macOS hasn’t allowed it.");
  expect(formatCaptureGap({ ...gap, timestamp_s: 75 })).toContain("System audio: stopped at ");
});

it("ends a message with one full stop, so that another sentence can follow", () => {
  expect(["Gone", "Gone.", "Gone? ", "Wait…"].map(sentence)).toEqual(["Gone.", "Gone.", "Gone?", "Wait…"]);
});
