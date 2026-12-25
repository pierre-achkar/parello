import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { DictationHistoryItem } from "../dictation/types";
import { DictationHistory } from "./DictationHistory";
import { flushDelete, Toasts } from "./ui/Toast";

afterEach(async () => {
  cleanup();
  await act(async () => { await flushDelete(); });
});

const item: DictationHistoryItem = {
  id: "h1", session_id: "s1", created_at: "2026-11-25T10:00:00Z",
  raw_text: "um I think I think we go", final_text: "I think we go.",
  language: "en", backend: null, model_id: null, duration_s: 3, timing_ms: {},
  cleanup_status: "completed", cleanup_model: "qwen3.5:4b", cleanup_warning: null,
  cleanup_mode: "polished", paste_status: "verified", paste_reason: null, paste_at: null,
};
const original: DictationHistoryItem = {
  ...item, final_text: item.raw_text, cleaned_text: "Ship it Monday.", cleanup_status: "skipped",
};

/** Deleted ids stay hidden for the whole file, so each delete test brings its own. */
const named = (id: string, text = id): DictationHistoryItem => ({ ...item, id, final_text: text });

function setup(items: DictationHistoryItem[], extra: Partial<Parameters<typeof DictationHistory>[0]> = {}) {
  const spies = {
    onDelete: vi.fn().mockResolvedValue(undefined),
    onRetryCleanup: vi.fn().mockResolvedValue(item),
    onUseOriginal: vi.fn().mockResolvedValue(original),
    onUseCleaned: vi.fn().mockResolvedValue(item),
  };
  const view = (rows: DictationHistoryItem[]) => (
    <>
      <DictationHistory items={rows} total={rows.length} loading={false} loadingMore={false} error={null}
        searchInput="" query="" emptyDescription="Nothing dictated yet." nextCursor={null} onSearch={vi.fn()}
        onLoadMore={vi.fn()} onReload={vi.fn()} {...spies} {...extra} />
      <Toasts />
    </>
  );
  const { rerender } = render(view(items));
  return { ...spies, user: userEvent.setup(), refresh: (rows: DictationHistoryItem[]) => rerender(view(rows)) };
}

const dialog = () => within(screen.getByRole("dialog", { name: "Dictation" }));

it("shows only the text and the time, with the rest in the sheet", async () => {
  const { user } = setup([item, { ...named("plain"), cleanup_status: "skipped" }]);
  expect(screen.queryByText(/English|Cleaned|Not cleaned|2 dictations/)).toBeNull();
  await user.click(screen.getByText("plain"));
  expect(dialog().getByText(/3 sec · English/)).toBeTruthy();
  expect(dialog().getByRole("button", { name: "Clean up" })).toBeTruthy();
});

it("shows the search from ten dictations, or while searching", () => {
  setup([item], { total: 9 });
  expect(screen.queryByRole("searchbox")).toBeNull();
  cleanup();
  setup([item], { total: 10 });
  expect(screen.getByRole("searchbox")).toBeTruthy();
  cleanup();
  setup([item], { total: 1, searchInput: "go" });
  expect(screen.getByRole("searchbox")).toBeTruthy();
});

it("moves the keyboard to the search with Command-K or Control-K", () => {
  setup([item], { total: 10 });
  const search = screen.getByRole("searchbox", { name: "Search your dictations" });
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  expect(document.activeElement).toBe(search);
  search.blur();
  fireEvent.keyDown(window, { key: "K", ctrlKey: true });
  expect(document.activeElement).toBe(search);
});

it("shows word-level changes once, in the sheet, and can use the original", async () => {
  const { user, onUseOriginal } = setup([item]);
  await user.click(screen.getByRole("article"));
  await user.click(dialog().getByRole("button", { name: "Changes" }));
  expect(document.querySelector("del")?.textContent).toBe("um ");
  expect(document.querySelector("ins")?.textContent).toContain("go.");
  await user.click(dialog().getByRole("button", { name: "Use original" }));
  expect(onUseOriginal).toHaveBeenCalledWith("h1");
});

it("marks a dictation that uses its original, and can go back", async () => {
  const { user, onUseCleaned } = setup([original]);
  await user.click(screen.getByRole("article"));
  expect(dialog().getByText("Ship it Monday.")).toBeTruthy();
  expect(dialog().getByText("Inserted (verified) · The original is used in your history only")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Use cleaned" }));
  expect(onUseCleaned).toHaveBeenCalledWith(item.id);
});

it("offers to clean a dictation whose cleanup failed", async () => {
  const { user, onRetryCleanup } = setup([{ ...item, cleanup_status: "failed" }]);
  expect(screen.queryByText("Not cleaned")).toBeNull();
  await user.click(screen.getByRole("article"));
  await user.click(dialog().getByRole("button", { name: "Retry cleanup" }));
  expect(onRetryCleanup).toHaveBeenCalledWith(item.id);
});

it("offers no second retry while cleaning", async () => {
  let finish!: (value: DictationHistoryItem) => void;
  const onRetryCleanup = vi.fn(() => new Promise<DictationHistoryItem>((resolve) => { finish = resolve; }));
  const { user } = setup([{ ...item, cleanup_status: "failed" }], { onRetryCleanup });
  await user.click(screen.getByRole("article"));
  await user.click(dialog().getByRole("button", { name: "Retry cleanup" }));
  expect(dialog().getByRole("button", { name: "Cleaning…" })).toHaveProperty("disabled", true);
  await act(async () => { finish(item); });
  expect(onRetryCleanup).toHaveBeenCalledTimes(1);
});

it("opens with Enter and Space, not from a button inside the row, and returns the keyboard", async () => {
  const { user } = setup([item]);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  screen.getByRole("button", { name: "Copy" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("dialog")).toBeNull();
  for (const key of ["{Enter}", " "]) {
    screen.getByRole("article").focus();
    await user.keyboard(key);
    expect(screen.getByRole("dialog", { name: "Dictation" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("article"));
  }
});

it("keeps the sheet on its dictation through a refresh, and closes it when that is gone", async () => {
  const { user, refresh } = setup([item]);
  await user.click(screen.getByRole("article"));
  refresh([named("newer"), { ...item, final_text: "We go now." }]);
  expect(dialog().getByText("We go now.")).toBeTruthy();
  refresh([named("newer")]);
  expect(screen.queryByRole("dialog")).toBeNull();
  refresh([item]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps a deleted row away when the list refreshes before the undo time ends", async () => {
  const gone = named("gone");
  const { user, onDelete, refresh } = setup([gone]);
  await user.click(screen.getByRole("button", { name: "Delete" }));
  refresh([{ ...gone }]); // the 5-second poll still returns it
  expect(screen.queryByRole("article")).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getByRole("article")).toBeTruthy();
});

it("moves to the next row's delete, then the previous one, then the heading", async () => {
  const { user } = setup([named("a"), named("b"), named("c")]);
  const button = (text: string) =>
    within(screen.getByText(text).closest("article")!).getByRole("button", { name: "Delete" });
  await user.click(button("b"));
  expect(document.activeElement).toBe(button("c"));
  await user.click(button("c"));
  expect(document.activeElement).toBe(button("a"));
  await user.click(button("a"));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "History" }));
});

it("deletes from the sheet with undo and moves to the next row", async () => {
  const { user } = setup([named("d"), named("e")]);
  await user.click(screen.getByText("d"));
  await user.click(dialog().getByRole("button", { name: "Delete" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("d")).toBeNull();
  expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("article"));
});

it("does not let a held Enter delete the next row", () => {
  setup([item]);
  const button = screen.getByRole("button", { name: "Delete" });
  expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
});

it("dates the rows under Earlier, with the year only when it is another one", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-22T12:00:00"));
  const at = (id: string, created_at: string) => ({ ...named(id), created_at });
  setup([at("now", "2026-12-22T09:05:00"), at("recent", "2026-11-25T11:21:00"), at("last", "2025-11-25T11:21:00")]);
  const time = (text: string) => screen.getByText(text).closest("article")!.querySelector(".dc-row__time")!.textContent;
  expect(time("now")).toMatch(/^9:05/);
  expect(time("recent")).toMatch(/^25 Nov, 11:21/);
  expect(time("last")).toMatch(/^25 Nov 2025, 11:21/);
  vi.useRealTimers();
});

it("announces changes itself while a toast would end an Undo", async () => {
  const failed = { ...named("failed"), cleanup_status: "failed" as const };
  const onRetryCleanup = vi.fn().mockResolvedValue({ ...failed, cleanup_status: "completed", final_text: "Better." });
  const { user } = setup([named("announce-gone"), failed, named("kept")], { onRetryCleanup });
  const rowOf = (text: string) => within(screen.getByText(text).closest("article")!);
  await user.click(rowOf("announce-gone").getByRole("button", { name: "Delete" }));
  await user.click(screen.getByText("failed"));
  await user.click(dialog().getByRole("button", { name: "Retry cleanup" }));
  expect(dialog().getByText("Cleaned up").getAttribute("aria-live")).toBe("polite");
  expect(screen.getByRole("button", { name: "Undo", hidden: true })).toBeTruthy();
  await user.keyboard("{Escape}");

  await user.click(screen.getByText("kept"));
  await user.click(dialog().getByRole("button", { name: "Use original" }));
  expect(dialog().getByText("Original text is used").getAttribute("aria-live")).toBe("polite");
  expect(screen.getByRole("button", { name: "Undo", hidden: true })).toBeTruthy();
});
