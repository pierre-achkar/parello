import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { nativeBridge } from "../dictation/nativeBridge";
import { useAppearance } from "./useAppearance";

afterEach(() => {
  delete window.__PARELLO_APPEARANCE_MODE__;
  document.documentElement.removeAttribute("data-appearance");
  document.documentElement.removeAttribute("data-color-scheme");
  vi.restoreAllMocks();
});

it("starts from the mode the Mac app injected and applies it", () => {
  window.__PARELLO_APPEARANCE_MODE__ = "dark";

  const { result } = renderHook(() => useAppearance());

  expect(result.current.mode).toBe("dark");
  expect(document.documentElement.dataset.appearance).toBe("dark");
  expect(document.documentElement.dataset.colorScheme).toBe("dark");
});

it("saves a choice through the native bridge and keeps the mode it confirms", async () => {
  const update = vi.spyOn(nativeBridge, "updateAppearance")
    .mockResolvedValue({ appearance_mode: "light" } as Awaited<ReturnType<typeof nativeBridge.updateAppearance>>);
  const { result } = renderHook(() => useAppearance());

  await act(async () => { await result.current.updateAppearance("light"); });

  expect(update).toHaveBeenCalledWith("light");
  expect(result.current.mode).toBe("light");
  expect(document.documentElement.dataset.colorScheme).toBe("light");
});

it("goes back to the previous mode and says so when the native save fails", async () => {
  window.__PARELLO_APPEARANCE_MODE__ = "light";
  vi.spyOn(nativeBridge, "updateAppearance").mockRejectedValue(new Error("no"));
  const { result } = renderHook(() => useAppearance());

  await act(async () => { await result.current.updateAppearance("dark"); });

  expect(result.current.mode).toBe("light");
  expect(document.documentElement.dataset.colorScheme).toBe("light");
  expect(result.current.error).toBeTruthy();
});
