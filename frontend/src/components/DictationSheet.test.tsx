import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { DictationHistoryItem } from "../dictation/types";
import { DictationSheet } from "./DictationSheet";

afterEach(cleanup);

const item: DictationHistoryItem = {
  id: "d1", session_id: "s1", created_at: new Date().toISOString(),
  raw_text: "ship it monday", final_text: "Ship it Monday.", language: "en", backend: "local",
  model_id: "local-model", duration_s: 9, timing_ms: {}, cleanup_status: "completed", cleanup_model: null,
  cleanup_warning: null, paste_status: "verified", paste_reason: null, paste_at: null,
};

it("shows cleaned text, the original, and the changes", async () => {
  const footer = vi.fn(() => null);
  render(<DictationSheet item={item} onClose={() => {}} footer={footer} />);
  expect(screen.getByText("Ship it Monday.")).toBeTruthy();
  expect(screen.getByText(/^Today, .+ · 9 sec · English$/)).toBeTruthy();
  expect(screen.getByText("Typed where your cursor was · Cleaned up on this Mac")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Original" }));
  expect(screen.getByText("ship it monday")).toBeTruthy();
  expect(footer).toHaveBeenLastCalledWith("orig", "ship it monday");
  await userEvent.click(screen.getByRole("button", { name: "Changes" }));
  expect(screen.getByRole("dialog").querySelector("del")?.textContent).toContain("ship");
  expect(footer).toHaveBeenLastCalledWith("diff", "Ship it Monday.");
  // The last word has no space after it; what was removed must not run into what replaced it.
  expect(screen.getByRole("dialog").querySelector(".dict-sheet__text")?.textContent).not.toContain("Monday.monday");
});

it("offers only the original when the text was not cleaned", () => {
  render(<DictationSheet item={{ ...item, cleanup_status: "failed", final_text: item.raw_text, paste_status: "skipped", language: "auto" }}
    onClose={() => {}} footer={() => null} />);
  expect(screen.getByRole("button", { name: "Cleaned" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Changes" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Original" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Not inserted · Not cleaned up yet")).toBeTruthy();
  expect(screen.getByText(/· 9 sec$/)).toBeTruthy();
});

it("closes with Done", async () => {
  const onClose = vi.fn();
  render(<DictationSheet item={item} onClose={onClose} footer={() => null} />);
  await userEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledOnce();
});
