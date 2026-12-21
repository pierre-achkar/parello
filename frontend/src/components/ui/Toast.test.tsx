import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteWithUndo, toast, Toasts, useHiddenIds } from "./Toast";

const Hidden = () => <span data-testid="hidden">{[...useHiddenIds()].join(",")}</span>;
beforeEach(() => { vi.useFakeTimers(); render(<><Toasts /><Hidden /></>); });
afterEach(async () => { await act(() => vi.advanceTimersByTimeAsync(10_000)); cleanup(); vi.useRealTimers(); });

it("does not delete when Undo is pressed", async () => {
  const commit = vi.fn().mockResolvedValue(null);
  act(() => deleteWithUndo("undo-me", "Helios", commit));
  expect(screen.getByRole("status").textContent).toContain("Deleted “Helios”");
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(commit).not.toHaveBeenCalled();
  expect(screen.getByTestId("hidden").textContent).not.toContain("undo-me");
});

it("deletes the first item at once when a second one is deleted", () => {
  const first = vi.fn().mockResolvedValue(null), second = vi.fn().mockResolvedValue(null);
  act(() => { deleteWithUndo("a", "A", first); deleteWithUndo("b", "B", second); });
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
});

it("deletes a waiting item when the window closes", () => {
  const commit = vi.fn().mockResolvedValue(null);
  act(() => { deleteWithUndo("c", "C", commit); window.dispatchEvent(new Event("pagehide")); });
  expect(commit).toHaveBeenCalledOnce();
});

it("brings the row back with the reason when the delete fails", async () => {
  act(() => deleteWithUndo("d", "D", () => Promise.reject(new Error("Disk is full."))));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(screen.getByRole("alert").textContent).toContain("Disk is full.");
  expect(screen.getByTestId("hidden").textContent).not.toMatch(/(^|,)d(,|$)/);
});

it("hides a plain message after 2.2 seconds", async () => {
  act(() => toast("Saved"));
  await act(() => vi.advanceTimersByTimeAsync(2200));
  expect(screen.getByRole("status").textContent).toBe("");
});
