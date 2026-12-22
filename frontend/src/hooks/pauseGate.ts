/** Cuts paused stretches out of the native audio stream, to the sample, so the saved recording has no hole and
 *  no silence. Times are seconds on the native capture clock; `nowMs` is Date.now(). */
const RATE = 16_000;

export class PauseGate {
  private cuts: { from: number; to: number | null }[] = [];
  private dropped: Record<string, number> = {};
  /** How far the capture clock is ahead of Date.now(), in seconds, as the last frames showed it. */
  private leads: number[] = [];
  private startLead = -Infinity;

  /** The capture clock now. A frame can only arrive after its last sample, so the frame with the shortest way here is
   *  the closest. Older frames are forgotten: over hours the two clocks drift apart, and a clock that is ahead would
   *  keep audio from after a press. */
  private now(nowMs: number) {
    return nowMs / 1000 + (this.leads.length ? Math.max(...this.leads) : this.startLead);
  }

  get paused() { return this.cuts.at(-1)?.to === null; }
  /** Native capture starts, at time 0: a pause ahead of the first frame needs a clock too. */
  start(nowMs: number) { this.startLead = -nowMs / 1000; }
  pause(nowMs: number) {
    // The estimate can move back a little; cuts must never overlap.
    if (!this.paused) this.cuts.push({ from: Math.max(this.cuts.at(-1)?.to ?? 0, this.now(nowMs)), to: null });
  }
  resume(nowMs: number) {
    const cut = this.cuts.at(-1);
    if (cut?.to === null) cut.to = Math.max(cut.from, this.now(nowMs));
  }

  /** Where a native time lands in the saved recording. */
  at(time: number) {
    return this.cuts.reduce((t, { from, to }) => t - Math.max(0, Math.min(time, to ?? Infinity) - from), time);
  }

  /** The part of a frame to keep, renumbered, or null when all of it falls in a pause. */
  frame(source: string, sequence: number, timestamp: number, samples: Float32Array, nowMs: number) {
    const end = timestamp + samples.length / RATE;
    this.leads = [...this.leads.slice(-15), end - nowMs / 1000];
    const index = (time: number) => Math.max(0, Math.min(samples.length, Math.round((time - timestamp) * RATE)));
    let kept = samples;
    for (const { from, to } of [...this.cuts].reverse()) {
      const a = index(from), b = index(to ?? Infinity);
      if (b <= a) continue;
      const next = new Float32Array(kept.length - (b - a));
      next.set(kept.subarray(0, a));
      next.set(kept.subarray(b), a);
      kept = next;
    }
    if (!kept.length) { this.dropped[source] = (this.dropped[source] ?? 0) + 1; return null; }
    return { samples: kept, sequence: sequence - (this.dropped[source] ?? 0), timestamp: this.at(timestamp) };
  }
}
