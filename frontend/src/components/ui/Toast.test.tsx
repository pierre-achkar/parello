import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteWithUndo, flushDelete, toast, Toasts, useHiddenIds } from "./Toast";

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

it("lets the Mac app quit only once every delete has been answered, and also when one fails", async () => {
  let answer!: () => void;
  const commit = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
  act(() => {
    deleteWithUndo("q1", "Q1", () => Promise.reject(new Error("Disk is full.")));
    deleteWithUndo("q2", "Q2", commit);
  });
  const { parelloBeforeQuit } = window as unknown as { parelloBeforeQuit: () => Promise<unknown> };
  const done = vi.fn();
  act(() => { void parelloBeforeQuit().then(done); });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(commit).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  await act(async () => { answer(); await vi.advanceTimersByTimeAsync(0); });
  expect(done).toHaveBeenCalledOnce();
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


async function failFirstWhileSecondWaits() {
  const second = vi.fn().mockResolvedValue(null);
  act(() => {
    deleteWithUndo("e", "E", () => Promise.reject(new Error("Disk is full.")));
    deleteWithUndo("f", "F", second);
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(second).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  expect(screen.getByTestId("hidden").textContent).not.toMatch(/(^|,)e(,|$)/);
  expect(screen.queryByRole("alert")).toBeNull();
  return second;
}

it("keeps a newer delete waiting when an older one fails, then says why", async () => {
  const second = await failFirstWhileSecondWaits();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(second).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("Disk is full.");
});

it("says why the older delete failed once the newer one is undone", async () => {
  const second = await failFirstWhileSecondWaits();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getByRole("alert").textContent).toContain("Disk is full.");
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(second).not.toHaveBeenCalled();
});

it("shows a new error over a held failure and then the held one", async () => {
  await failFirstWhileSecondWaits();
  act(() => toast("Could not copy.", true));
  expect(screen.getByRole("alert").textContent).toContain("Could not copy.");
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(screen.getByRole("alert").textContent).toContain("Disk is full.");
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(screen.getByRole("alert").textContent).toBe("");
});

it("says a held failure after a flush when nothing else shows", async () => {
  const second = await failFirstWhileSecondWaits();
  await act(() => flushDelete());
  expect(second).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("Disk is full.");
});
