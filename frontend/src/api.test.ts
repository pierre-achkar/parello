import { afterEach, expect, it, vi } from "vitest";

import { api } from "./api";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

it("says in plain words that there was no answer, and leaves a cancel alone", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Load failed"); }));
  await expect(api.listJobs()).rejects.toThrow("Parello didn’t answer. Try again in a moment.");
  const abort = new DOMException("Aborted", "AbortError");
  vi.stubGlobal("fetch", vi.fn(async () => { throw abort; }));
  await expect(api.listJobs()).rejects.toBe(abort);
});

it("shows the engine's text, and a plain sentence when there is none", async () => {
  answer(500, {});
  await expect(api.listJobs()).rejects.toThrow("That didn’t work (error 500). Try again.");
  answer(422, { detail: [{ msg: "field required" }] });
  await expect(api.listJobs()).rejects.toThrow("That didn’t work (error 422). Try again.");
  answer(409, { detail: "A recording is running." });
  await expect(api.getBrief("a")).rejects.toThrow("A recording is running.");
  answer(404, {});
  await expect(api.getBrief("a")).resolves.toBeNull();
});
