import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { DictationHistoryItem } from "../dictation/types";
import { DictationHistory } from "./DictationHistory";

afterEach(cleanup);

const item: DictationHistoryItem = {
  id: "h1", session_id: "s1", created_at: "2026-11-25T10:00:00Z",
  raw_text: "um I think I think we go", final_text: "I think we go.",
  language: "en", backend: null, model_id: null, duration_s: 3, timing_ms: {},
  cleanup_status: "completed", cleanup_model: "qwen3.5:4b", cleanup_warning: null,
  cleanup_mode: "polished", paste_status: "verified", paste_reason: null, paste_at: null,
};

function setup(onUseOriginal = vi.fn().mockResolvedValue({ ...item, final_text: item.raw_text, cleanup_status: "skipped" })) {
  render(<DictationHistory items={[item]} loading={false} loadingMore={false} error={null} query=""
    emptyDescription="" nextCursor={null} onLoadMore={vi.fn()} onDelete={vi.fn()}
    onRetryCleanup={vi.fn()} onUseOriginal={onUseOriginal} onReload={vi.fn()} />);
  return onUseOriginal;
}

it("shows word-level changes with a history-only hint", async () => {
  const user = userEvent.setup();
  setup();
  await user.click(screen.getByRole("button", { name: "Show changes" }));

  expect(document.querySelector("del")?.textContent).toBe("um ");
  expect(document.querySelector("ins")?.textContent).toContain("go.");
  expect(screen.getByText(/History only/)).toBeTruthy();
});

it("Use original asks the server to restore the raw text", async () => {
  const user = userEvent.setup();
  const onUseOriginal = setup();
  await user.click(screen.getByRole("button", { name: "Use original" }));
  expect(onUseOriginal).toHaveBeenCalledWith("h1");
});
