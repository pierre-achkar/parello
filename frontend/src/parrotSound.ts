// The parrot's click sounds, generated with Web Audio: no audio file to ship or license.

type Voice = {
  type?: OscillatorType; points: Array<[number, number]>; at?: number; vol?: number;
  vibrato?: number; depth?: number; filter?: number;
};

let context: AudioContext | undefined;
let quiet = false;

/** While a meeting is recording the parrot stays silent, so it never ends up in a transcript. */
export function setParrotQuiet(next: boolean) { quiet = next; }

// One oscillator whose pitch follows `points` ([seconds, hertz] pairs).
function voice(c: AudioContext, { type = "sine", points, at = 0, vol = 0.25, vibrato = 0, depth = 0, filter }: Voice) {
  const start = c.currentTime + at;
  const end = points[points.length - 1][0];
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(points[0][1], start);
  for (const [t, hz] of points.slice(1)) osc.frequency.exponentialRampToValueAtTime(hz, start + t);
  if (vibrato) {
    const lfo = c.createOscillator();
    const amount = c.createGain();
    lfo.frequency.value = vibrato;
    amount.gain.value = depth;
    lfo.connect(amount).connect(osc.frequency);
    lfo.start(start);
    lfo.stop(start + end);
  }
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(vol, start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + end);
  let node: AudioNode = osc;
  if (filter) {
    const band = c.createBiquadFilter();
    band.type = "bandpass";
    band.frequency.value = filter;
    band.Q.value = 1.2;
    node = osc.connect(band);
  }
  node.connect(gain).connect(c.destination);
  osc.start(start);
  osc.stop(start + end + 0.02);
}

const SOUNDS: Voice[][] = [
  [ // squawk
    { type: "sawtooth", points: [[0, 850], [0.08, 1500], [0.3, 650]], vibrato: 38, depth: 180, filter: 1900, vol: 0.35 },
    { type: "square", points: [[0, 1700], [0.08, 2600], [0.28, 1200]], vibrato: 38, depth: 240, filter: 2600, vol: 0.08 },
  ],
  [ // chirp-chirp
    { points: [[0, 2300], [0.07, 3600]], vol: 0.22 },
    { points: [[0, 2500], [0.08, 3900]], at: 0.13, vol: 0.22 },
  ],
  [ // whistle
    { points: [[0, 1100], [0.18, 2700]], vol: 0.2 },
    { points: [[0, 2500], [0.1, 2800], [0.34, 900]], at: 0.26, vol: 0.2 },
  ],
];

/** Plays one of the sounds at random. Returns false when it stayed silent. */
export function playParrot(): boolean {
  if (quiet || typeof AudioContext === "undefined") return false;
  try {
    context ??= new AudioContext();
    void context.resume();
    for (const part of SOUNDS[Math.floor(Math.random() * SOUNDS.length)]) voice(context, part);
    return true;
  } catch {
    return false; // a sound is never worth an error
  }
}
