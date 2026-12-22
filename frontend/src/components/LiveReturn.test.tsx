import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { LiveState } from "../hooks/useLiveSession";
import { LiveReturn } from "./LiveReturn";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows the live recording duration and returns to Meetings", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const onReturn = vi.fn();
  render(<LiveReturn live={{ startedAt: 80_000, pausedAt: null } as LiveState} onReturn={onReturn} />);

  expect(screen.getByRole("button", { name: "Recording 0:20 · Return" })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(22_000); });
  expect(screen.getByRole("button", { name: "Recording 0:42 · Return" })).toBeTruthy();
  screen.getByRole("button", { name: "Recording 0:42 · Return" }).click();
  expect(onReturn).toHaveBeenCalledOnce();
});

it("does not look like a running recording while paused", () => {
  render(<LiveReturn live={{ startedAt: 80_000, pausedAt: 92_000 } as LiveState} onReturn={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Paused 0:12 · Return" }).className).toContain("is-paused");
});
