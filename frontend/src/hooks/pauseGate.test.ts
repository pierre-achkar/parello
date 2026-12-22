import { expect, it } from "vitest";
import { PauseGate } from "./pauseGate";

const second = () => new Float32Array(16_000).fill(0.5);

/** Two sources, 1 s frames, the system source 0.25 s behind the microphone. */
function run(pauseAtMs: number, resumeAtMs: number) {
  const gate = new PauseGate();
  const kept: Record<string, { sequence: number; timestamp: number; length: number }[]> = { mic: [], system: [] };
  const events = [
    ...[...Array(10).keys()].flatMap((i) => [
      { ms: (i + 1) * 1000, run: () => push("mic", i, i) },
      { ms: (i + 1.25) * 1000, run: () => push("system", i, i + 0.25) }]),
    { ms: pauseAtMs, run: () => gate.pause(pauseAtMs) }, { ms: resumeAtMs, run: () => gate.resume(resumeAtMs) },
  ].sort((a, b) => a.ms - b.ms);
  let now = 0;
  function push(source: string, sequence: number, timestamp: number) {
    const frame = gate.frame(source, sequence, timestamp, second(), now);
    if (frame) kept[source].push({ sequence: frame.sequence, timestamp: frame.timestamp, length: frame.samples.length / 16_000 });
  }
  for (const event of events) { now = event.ms; event.run(); }
  return kept;
}

it.each([[3400, 6700], [3400, 3600], [3000, 9000]])("leaves no gap, overlap or lost sequence (pause %i–%i ms)", (from, to) => {
  const kept = run(from, to);
  for (const frames of Object.values(kept)) {
    frames.forEach((frame, i) => {
      expect(frame.sequence).toBe(i);
      if (i) expect(frame.timestamp).toBeCloseTo(frames[i - 1].timestamp + frames[i - 1].length, 3);
    });
    expect(frames.reduce((sum, f) => sum + f.length, 0)).toBeCloseTo(10 - (to - from) / 1000, 3);
  }
});

it("keeps nothing while paused, even when the recording is stopped from there", () => {
  const gate = new PauseGate();
  gate.frame("mic", 0, 0, second(), 1000);
  gate.pause(1000);
  expect(gate.frame("mic", 1, 1, second(), 2000)).toBeNull();
  expect(gate.at(2)).toBe(1);
});

it("keeps what was said before a pause that comes ahead of the first frame, and nothing from the pause", () => {
  const gate = new PauseGate();
  gate.start(0);
  gate.pause(300);
  gate.resume(800);
  const frame = gate.frame("mic", 0, 0.1, second(), 1100)!;
  expect(frame.samples.length / 16_000).toBeCloseTo(0.5, 3);
  expect([frame.sequence, frame.timestamp]).toEqual([0, 0.1]);
});

it("keeps the last words when a late frame arrives between two quick pauses", () => {
  const gate = new PauseGate();
  gate.frame("mic", 1, 1, second(), 2000);
  gate.pause(2200);
  gate.resume(2900);
  gate.frame("system", 1, 1.8, second(), 2900); // 0.1 s late: that is no reason to think it is 2.8
  gate.pause(2950);
  const frame = gate.frame("mic", 2, 2, second(), 3000)!;
  expect(frame.samples.length / 16_000).toBeCloseTo(0.25, 3);
  expect(gate.at(3)).toBeCloseTo(frame.timestamp + 0.25, 3);
});

it("does not lose microphone audio because the system frame was slow", () => {
  const gate = new PauseGate();
  gate.start(0);
  gate.frame("mic", 0, 0, second(), 1000);
  gate.frame("system", 0, 0.1, second(), 1500); // 400 ms late
  gate.pause(1600);
  expect(gate.frame("mic", 1, 1, second(), 2000)!.samples.length / 16_000).toBeCloseTo(0.6, 3);
});

/** Two hours of frames, each 40 ms on its way, then Pause and Resume 10 s later. `ppm` is how much faster Date.now()
 *  runs than the capture clock; native capture starts 0.3 s after the anchor. Returns the cut minus the presses. */
function afterTwoHours(ppm: number, jitterMs = 0) {
  const wall = (native: number) => (native + 0.3) * 1000 * (1 + ppm / 1e6);
  const gate = new PauseGate();
  gate.start(0);
  let time = 0, sequence = 0;
  const run = (until: number) => {
    for (; time < until; time++, sequence++) {
      gate.frame("mic", sequence, time, second(), wall(time + 1.04) + (sequence % 5) * jitterMs);
    }
  };
  run(7200);
  gate.pause(wall(7200.5));
  run(7210);
  gate.resume(wall(7210.5));
  const from = gate.at(7205), length = 7215 - gate.at(7215);
  return { pause: from - 7200.5, resume: from + length - 7210.5 };
}

it.each([[0, 0], [100, 0], [-100, 0], [100, 60]])("still cuts at the press after two hours (%i ppm, %i ms jitter)", (ppm, jitter) => {
  const off = afterTwoHours(ppm, jitter);
  for (const error of Object.values(off)) {
    // Never ahead of the press by more than a few ms, and behind it only by the time a frame needs to arrive.
    expect(error).toBeLessThan(0.005);
    expect(error).toBeGreaterThan(-0.05);
  }
});
