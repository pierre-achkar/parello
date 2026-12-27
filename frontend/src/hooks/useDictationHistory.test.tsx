import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictationHistoryItem, DictationHistoryPage } from "../dictation/types";
import { useDictationHistory } from "./useDictationHistory";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(api, "getDictationPreferences").mockRejectedValue(new Error("not needed"));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** `minute` sets the age; the session id breaks ties, as on the server. */
const row = (id: string, minute: number) =>
  ({ id, session_id: id, created_at: `2026-10-20T10:${String(minute).padStart(2, "0")}:00Z` }) as DictationHistoryItem;
const page = (items: DictationHistoryItem[], next_cursor: string | null): DictationHistoryPage =>
  ({ items, next_cursor, total: items.length });
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** A list with one page loaded and one more below it, then one refresh returning `next`. */
async function refreshed(first: DictationHistoryItem[], below: DictationHistoryItem[], next: DictationHistoryPage) {
  const list = vi.spyOn(api, "listDictationHistory")
    .mockResolvedValueOnce(page(first, "c1"))
    .mockResolvedValueOnce(page(below, "c2"))
    .mockResolvedValue(next);
  const { result } = renderHook(() => useDictationHistory());
  await tick();
  await act(async () => { await result.current.loadMore(); });
  await tick(5000);
  expect(list).toHaveBeenCalledTimes(3);
  return { ids: result.current.items.map((item) => item.id), cursor: result.current.nextCursor };
}

it("keeps the loaded rows when the refreshed page reaches them", async () => {
  expect(await refreshed([row("b", 20)], [row("a", 10)], page([row("c", 30), row("b", 20)], "new")))
    .toEqual({ ids: ["c", "b", "a"], cursor: "c2" });
});

it("starts again when more than a page arrived, so no row is skipped", async () => {
  expect(await refreshed([row("b", 20)], [row("a", 10)], page([row("e", 50), row("d", 40)], "new")))
    .toEqual({ ids: ["e", "d"], cursor: "new" });
});

it("orders equal times like the server", async () => {
  // "z" sorts above the page's last row, so its absence means it is gone; "m" sorts below it.
  expect(await refreshed([row("z", 20), row("n", 20)], [row("m", 20)], page([row("n", 20)], "new")))
    .toEqual({ ids: ["n", "m"], cursor: "c2" });
});

it("starts again when the only row both lists had was just deleted", async () => {
  vi.spyOn(api, "deleteDictationHistory").mockResolvedValue(null);
  vi.spyOn(api, "listDictationHistory")
    .mockResolvedValueOnce(page([row("shared", 20), row("old", 10)], "c1"))
    .mockResolvedValue(page([row("new", 30)], "new"));
  const { result } = renderHook(() => useDictationHistory());
  await tick();
  await act(async () => { await result.current.remove("shared"); });
  await tick(5000);
  expect(result.current.items.map((item) => item.id)).toEqual(["new"]);
  expect(result.current.nextCursor).toBe("new");
});

it("takes the page as it is when nothing was listed", async () => {
  vi.spyOn(api, "listDictationHistory")
    .mockResolvedValueOnce(page([], null))
    .mockResolvedValue(page([row("a", 10)], "new"));
  const { result } = renderHook(() => useDictationHistory());
  await tick();
  await tick(5000);
  expect(result.current.items.map((item) => item.id)).toEqual(["a"]);
  expect(result.current.nextCursor).toBe("new");
});

it("keeps a known empty list on screen while it reloads", async () => {
  const list = vi.spyOn(api, "listDictationHistory")
    .mockResolvedValueOnce(page([], null))
    .mockReturnValue(new Promise(() => {}));
  const { result } = renderHook(() => useDictationHistory());
  await tick();
  expect(result.current.loading).toBe(false);
  await tick(5000);
  expect(list).toHaveBeenCalledTimes(2);
  expect(result.current.loading).toBe(false);
});

it("drops an older page when a refresh moved the list on in the meantime", async () => {
  const answers: ((value: DictationHistoryPage) => void)[] = [];
  vi.spyOn(api, "listDictationHistory")
    .mockResolvedValueOnce(page([row("b", 20)], "c1"))
    .mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
  const { result } = renderHook(() => useDictationHistory());
  await tick();
  await tick(5000); // the refresh is on its way
  act(() => { void result.current.loadMore(); });
  await act(async () => { answers[0](page([row("e", 50), row("d", 40)], "new")); });
  // Adding "a" now would hide that "c" and "b" are missing in between.
  await act(async () => { answers[1](page([row("a", 10)], "c2")); });
  expect(result.current.items.map((item) => item.id)).toEqual(["e", "d"]);
  expect(result.current.nextCursor).toBe("new");
});
