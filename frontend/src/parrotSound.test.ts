import { afterEach, expect, test, vi } from "vitest";

import { playParrot, setParrotQuiet } from "./parrotSound";

afterEach(() => { setParrotQuiet(false); vi.unstubAllGlobals(); });

function stubAudio() {
  const started = vi.fn();
  const param = () => ({ value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  const node = () => {
    const self: Record<string, unknown> = { frequency: param(), gain: param(), Q: param(), start: started, stop: vi.fn() };
    self.connect = (next: unknown) => next;
    return self;
  };
  vi.stubGlobal("AudioContext", class {
    currentTime = 0; destination = {};
    resume = () => Promise.resolve();
    createOscillator = node; createGain = node; createBiquadFilter = node;
  });
  return started;
}

test("the parrot makes a sound, but never while a meeting is recording", () => {
  const started = stubAudio();
  setParrotQuiet(true);
  expect(playParrot()).toBe(false);
  expect(started).not.toHaveBeenCalled();
  setParrotQuiet(false);
  expect(playParrot()).toBe(true);
  expect(started).toHaveBeenCalled();
});

test("without Web Audio the click does nothing", () => {
  vi.stubGlobal("AudioContext", undefined);
  expect(playParrot()).toBe(false);
});
