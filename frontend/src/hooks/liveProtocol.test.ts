import { expect, it } from "vitest";

import { applyLiveSegmentDelta, replayUnacknowledgedFrames } from "./liveProtocol";

it("replaces a changed segment suffix without duplicating committed transcript text", () => {
  const committed = { id: "live-0", start: 0, end: 0.4, text: "Hello", state: "committed" as const };
  const provisional = { id: "live-1", start: 0.4, end: 0.7, text: " there", state: "provisional" as const };
  const updated = { ...provisional, state: "committed" as const };
  const next = { id: "live-2", start: 0.8, end: 1, text: " again", state: "provisional" as const };

  expect(applyLiveSegmentDelta([committed, provisional], 1, [updated, next])).toEqual([
    committed, updated, next,
  ]);
});

it("updates the existing segment buffer so a short tail edit does not copy meeting history", () => {
  const original = [
    { id: "live-0", start: 0, end: 0.4, text: "Hello", state: "committed" as const },
    { id: "live-1", start: 0.4, end: 0.7, text: " there", state: "provisional" as const },
  ];
  const updated = { ...original[1], state: "committed" as const };

  const result = applyLiveSegmentDelta(original, 1, [updated]);

  expect(result).toBe(original);
  expect(original).toEqual([original[0], updated]);
});

it("replays only in-flight frames the server has not durably committed", () => {
  const committed = { samples: new Float32Array([1]), sequence: 0, timestamp: 0 };
  const pending = { samples: new Float32Array([2]), sequence: 1, timestamp: 0.25 };
  const inFlight = new Map([[0, committed], [1, pending]]);

  expect(replayUnacknowledgedFrames(inFlight, 1)).toEqual([pending]);
  expect(inFlight.size).toBe(0);
});
