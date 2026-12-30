import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { Job } from "../types";
import { metaLine } from "../format";
import { JobRow } from "./JobRow";

afterEach(cleanup);

function job(overrides: Partial<Job>): Job {
  return {
    id: "meeting-1", filename: "sync.wav", title: "Product sync", mode: "transcribe",
    language: "en", detected_language: null, transcript_language: null, num_speakers: null, status: "running",
    stage: "transcribing", stage_label: "Transcribing", indeterminate: false, error: null,
    duration: null, speakers: [], created_at: 1, elapsed: 1, eta: null, progress: 0.42,
    outputs: [], cancellable: true, retryable: false, retry_of: null, brief_generating: false,
    origin: "upload", asr_backend: null, asr_model: null, diarization_model: null,
    live_backend: null, live_model: null,
    ...overrides,
  } as Job;
}

it("shows real progress and lets the user cancel an active meeting", async () => {
  const user = userEvent.setup();
  const onCancel = vi.fn(async () => {});
  render(<JobRow job={job({})} onOpen={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()}
    onCancel={onCancel} onRetry={vi.fn()} />);

  const bar = screen.getByRole("progressbar", { name: "Product sync progress" });
  expect(bar.getAttribute("aria-valuenow")).toBe("42");
  expect((bar.firstElementChild as HTMLElement).style.width).toBe("42%");
  expect(document.querySelector(".meta")?.textContent).toBe("Transcribing… · 42%");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
});

it("shows when a recording started, not when it ended", () => {
  const started = new Date(2026, 11, 3, 10, 0).getTime();
  render(<JobRow job={job({ status: "done", origin: "live", recorded_at: started / 1000, created_at: started / 1000 + 3600 })}
    onOpen={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()} />);
  expect(document.querySelector<HTMLElement>(".time")?.title)
    .toBe(new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(started));
});

it("shows an unmeasured bar and no percentage when the stage cannot be measured", () => {
  render(<JobRow job={job({ indeterminate: true })} onOpen={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()}
    onCancel={vi.fn()} onRetry={vi.fn()} />);
  const bar = screen.getByRole("progressbar");
  expect(bar.hasAttribute("aria-valuenow")).toBe(false);
  expect(bar.className).toContain("is-unmeasured");
  expect(document.querySelector(".meta")?.textContent).toBe("Transcribing…");
});

it("saves a new name with Enter, keeps it with Escape, and gives the focus back", async () => {
  const user = userEvent.setup();
  const onRename = vi.fn(async () => {});
  render(<JobRow job={job({ status: "done" })} onOpen={vi.fn()} onRemove={vi.fn()} onRename={onRename}
    onCancel={vi.fn()} onRetry={vi.fn()} />);
  const rename = () => screen.getByRole("button", { name: "Rename Product sync" });
  await user.click(rename());
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), " two{Escape}");
  expect(onRename).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(rename());
  await user.click(rename());
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), " two{Enter}");
  await waitFor(() => expect(onRename).toHaveBeenCalledWith("meeting-1", "Product sync two"));
  await waitFor(() => expect(document.activeElement).toBe(rename()));
});

it("leaves the focus alone when a name is saved after the user moved on", async () => {
  const user = userEvent.setup();
  let finish!: () => void;
  const onRename = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  render(<><JobRow job={job({ status: "done" })} onOpen={vi.fn()} onRemove={vi.fn()} onRename={onRename}
    onCancel={vi.fn()} onRetry={vi.fn()} /><input aria-label="Other row" /></>);
  await user.click(screen.getByRole("button", { name: "Rename Product sync" }));
  await user.type(screen.getByRole("textbox", { name: "Recording name" }), " two{Enter}");
  const other = screen.getByRole("textbox", { name: "Other row" });
  await user.type(other, "still ty");
  finish();
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Recording name" })).toBeNull());
  await user.keyboard("ping");
  expect((other as HTMLInputElement).value).toBe("still typing");
});

it("offers retry when a failed meeting can be retried", async () => {
  const user = userEvent.setup();
  const onRetry = vi.fn(async () => {});
  render(<JobRow job={job({ status: "error", cancellable: false, retryable: true,
    error: "Audio decoder failed." })} onOpen={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()}
    onCancel={vi.fn()} onRetry={onRetry} />);

  expect(document.querySelector(".meta")?.textContent).toBe("Audio decoder failed.");
  expect(document.querySelector(".pill--error")?.textContent).toBe("Failed");
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(onRetry).toHaveBeenCalledOnce());
});

it("labels the retry button Transcribe again on a finished meeting", () => {
  render(<JobRow job={job({ status: "done", cancellable: false, retryable: true })} onOpen={vi.fn()}
    onRemove={vi.fn()} onRename={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Transcribe again" })).toBeTruthy();
});

it("starts a finished row's meta with live or imported, then the language", () => {
  const done: Partial<Job> = { status: "done", mode: "both", duration: 65, speakers: ["A", "B"] };
  expect(metaLine(job({ ...done, origin: "live", transcript_language: "de" })))
    .toBe("Recorded live · Transcript + speakers · 1:05 · 2 speakers · German");
  expect(metaLine(job({ ...done, origin: "upload", transcript_language: "de+en" })))
    .toBe("Imported · Transcript + speakers · 1:05 · 2 speakers · German/English");
  expect(metaLine(job({ ...done, origin: "upload", detected_language: "fr" })))
    .toBe("Imported · Transcript + speakers · 1:05 · 2 speakers · FR");
  expect(metaLine(job({ ...done, origin: "upload" })))
    .toBe("Imported · Transcript + speakers · 1:05 · 2 speakers");
});

it("keeps row actions in the tab order and groups them for the hover and focus-within reveal", async () => {
  const user = userEvent.setup();
  render(<JobRow job={job({ status: "done", retryable: true })} onOpen={vi.fn()} onRemove={vi.fn()}
    onRename={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()} />);
  await user.tab();
  expect(document.activeElement?.className).toContain("trow-open");
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Rename/ }));
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Transcribe again" }));
  expect(document.activeElement?.closest(".acts")).toBeTruthy();
});
