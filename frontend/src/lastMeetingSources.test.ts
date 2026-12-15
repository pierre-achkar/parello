import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { lastMeetingSources } from "./App";

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("defaults to the microphone", () => {
  expect(lastMeetingSources()).toEqual(["microphone"]);
});

it("reuses the last valid sources and ignores junk", () => {
  localStorage.setItem("parello.lastMeetingSources", JSON.stringify(["system", "microphone", "x", "system"]));
  expect(lastMeetingSources()).toEqual(["system", "microphone"]);
  localStorage.setItem("parello.lastMeetingSources", "{not json");
  expect(lastMeetingSources()).toEqual(["microphone"]);
});
