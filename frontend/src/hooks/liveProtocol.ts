import type { LiveSegment } from "../types";

export type { LiveSegment } from "../types";

export interface PendingFrame {
  samples: Float32Array;
  sequence?: number;
  timestamp?: number;
}

export interface InFlightFrame extends PendingFrame {
  sequence: number;
  timestamp: number;
}

export function applyLiveSegmentDelta(
  current: LiveSegment[],
  replaceFrom: number,
  suffix: LiveSegment[],
): LiveSegment[] {
  // The hook owns this buffer; replacing its suffix avoids copying all prior
  // meeting segments for the usual append/provisional-tail update.
  const boundary = Number.isFinite(replaceFrom)
    ? Math.max(0, Math.min(current.length, Math.floor(replaceFrom)))
    : current.length;
  current.splice(boundary, current.length - boundary, ...suffix);
  return current;
}

export function replayUnacknowledgedFrames(
  inFlight: Map<number, InFlightFrame>,
  nextDurableSequence: number,
): InFlightFrame[] {
  const replay = [...inFlight.values()]
    .filter((frame) => frame.sequence >= nextDurableSequence)
    .sort((left, right) => left.sequence - right.sequence);
  inFlight.clear();
  return replay;
}
