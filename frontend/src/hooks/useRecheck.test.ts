import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { RECHECK_MS, useRecheck } from "./useRecheck";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("looks again on a timer and on return to the window, but only while a problem is shown", async () => {
  const check = vi.fn(async () => {});
  const { rerender } = renderHook(({ active }) => useRecheck(active, check), { initialProps: { active: true } });
  expect(check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledTimes(2);
  rerender({ active: false });
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(RECHECK_MS * 3);
  expect(check).toHaveBeenCalledTimes(2);
});

it("never runs two looks at once and survives one that fails", async () => {
  let fail = (_reason: Error) => {};
  const check = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
  renderHook(() => useRecheck(true, check));
  await vi.advanceTimersByTimeAsync(RECHECK_MS * 3);
  expect(check).toHaveBeenCalledTimes(1);
  fail(new Error("offline"));
  await vi.advanceTimersByTimeAsync(RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(2);
});

it("does not look while the window is hidden or after unmounting", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const check = vi.fn(async () => {});
  const { unmount } = renderHook(() => useRecheck(true, check));
  await vi.advanceTimersByTimeAsync(RECHECK_MS * 2);
  expect(check).not.toHaveBeenCalled();
  visibility.mockReturnValue("visible");
  await vi.advanceTimersByTimeAsync(RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(1);
  unmount();
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(RECHECK_MS * 2);
  expect(check).toHaveBeenCalledTimes(1);
  visibility.mockRestore();
});
