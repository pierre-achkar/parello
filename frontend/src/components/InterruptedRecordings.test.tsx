import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { InterruptedRecordings } from "./InterruptedRecordings";

vi.mock("../api", () => ({
  api: { listLiveRecoveries: vi.fn(), recoverLiveSession: vi.fn(), discardLiveRecovery: vi.fn() },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("shows unreadable local journals as a warning without a recovery action", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "meeting-1",
    status: "unreadable",
    error: "Recording journal could not be checked: invalid JSON.",
    sources: [],
    gaps: [],
  }]);

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  expect((await screen.findByRole("alert")).textContent).toBe("This recording could not be read. Its audio is still on this Mac.");
  expect(screen.getByText("A recording needs attention")).toBeTruthy();
  expect(screen.queryByText(/Everything recorded until then/)).toBeNull();
  expect(screen.queryByRole("button", { name: /recover recording/i })).toBeNull();
});

it("shows the timestamp location of recovered recording gaps", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "meeting-gap",
    status: "interrupted",
    sources: [{ id: "microphone", label: "Microphone", committed_chunks: 2,
      committed_samples: 32_000, gaps: [] }],
    gaps: [{ source_id: "microphone", reason: "timestamp_gap", from_timestamp_s: 61,
      to_timestamp_s: 62, duration_seconds: 1 }],
  }]);

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  expect(await screen.findByText("Microphone: nothing was recorded from 1:01 to 1:02")).toBeTruthy();
  expect(screen.getByText("A recording was interrupted")).toBeTruthy();
  expect(screen.getByText("Everything recorded until then is saved on this Mac. Recover it to get the transcript.")).toBeTruthy();
  expect(screen.getByText("part of the audio may be missing")).toBeTruthy();
  expect(screen.getByText("Show what is missing")).toBeTruthy();
});

it("discards an empty interrupted attempt without an extra confirmation", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "empty-attempt",
    status: "interrupted",
    sources: [{ id: "microphone", label: "Microphone", committed_chunks: 0,
      committed_samples: 0, gaps: [] }],
    gaps: [],
  }]);
  vi.mocked(api.discardLiveRecovery).mockResolvedValue({ ok: true });

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  expect(await screen.findByText("nothing was recorded")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Delete recording" }));

  await waitFor(() => expect(api.discardLiveRecovery).toHaveBeenCalledWith("empty-attempt"));
  expect(screen.queryByRole("button", { name: "Recover recording" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete recording" })).toBeNull();
});

it("does not offer discard when the recording is still marked active", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "active-attempt",
    status: "recording",
    sources: [{ id: "microphone", label: "Microphone", committed_chunks: 0,
      committed_samples: 0, gaps: [] }],
    gaps: [],
  }]);

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  expect(await screen.findByRole("button", { name: "Recover recording" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete recording" })).toBeNull();
});

it("requires confirmation before discarding an interrupted attempt with audio", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "saved-attempt",
    status: "interrupted",
    sources: [{ id: "microphone", label: "Microphone", committed_chunks: 1,
      committed_samples: 16_000, gaps: [] }],
    gaps: [],
  }]);
  vi.mocked(api.discardLiveRecovery).mockResolvedValue({ ok: true });

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  await userEvent.click(await screen.findByRole("button", { name: "Delete recording" }));
  expect(screen.getByText("This deletes the recording and its audio for good.")).toBeTruthy();
  expect(api.discardLiveRecovery).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Delete" }));

  await waitFor(() => expect(api.discardLiveRecovery).toHaveBeenCalledWith("saved-attempt"));
  expect(screen.queryByRole("button", { name: "Recover recording" })).toBeNull();
});

it("requires confirmation before discarding an unreadable recording", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([{
    id: "unreadable-attempt",
    status: "unreadable",
    error: "Recording journal could not be checked.",
    sources: [],
    gaps: [],
  }]);
  vi.mocked(api.discardLiveRecovery).mockResolvedValue({ ok: true });

  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);

  await userEvent.click(await screen.findByRole("button", { name: "Delete recording" }));
  expect(screen.getByText("This deletes the recording and its audio for good.")).toBeTruthy();
  expect(api.discardLiveRecovery).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Delete" }));

  await waitFor(() => expect(api.discardLiveRecovery).toHaveBeenCalledWith("unreadable-attempt"));
  expect(screen.queryByRole("button", { name: "Delete recording" })).toBeNull();
});

const interrupted = { id: "m", status: "interrupted" as const, gaps: [],
  sources: [{ id: "microphone", label: "Microphone", committed_chunks: 2, committed_samples: 32_000, gaps: [] }] };

it("moves the keyboard to the confirm button after Delete recording", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([interrupted]);
  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Delete recording" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete" }));
  expect(api.discardLiveRecovery).not.toHaveBeenCalled();
});

it("takes back the request to wait once the other work is done", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([interrupted]);
  vi.mocked(api.recoverLiveSession).mockRejectedValue(new Error("Wait for current transcription work to finish before recovery."));
  const props = { refreshToken: 0, onRecovered: vi.fn() };
  const { rerender } = render(<InterruptedRecordings {...props} busy />);
  await userEvent.click(await screen.findByRole("button", { name: "Recover recording" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/^Wait for/);
  rerender(<InterruptedRecordings {...props} busy={false} />);
  expect(screen.queryByRole("alert")).toBeNull();
  // An error for another reason stays.
  await userEvent.click(screen.getByRole("button", { name: "Recover recording" }));
  await screen.findByRole("alert");
  rerender(<InterruptedRecordings {...props} busy />);
  rerender(<InterruptedRecordings {...props} busy={false} />);
  expect(screen.getByRole("alert")).toBeTruthy();
});

it("names several interrupted recordings together", async () => {
  vi.mocked(api.listLiveRecoveries).mockResolvedValue([interrupted, { ...interrupted, id: "n" }]);
  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);
  expect(await screen.findByText("Some recordings were interrupted")).toBeTruthy();
  expect(screen.getByText("Everything recorded until then is saved on this Mac. Recover them to get the transcripts.")).toBeTruthy();
});

it("says that it could not look for interrupted recordings", async () => {
  vi.mocked(api.listLiveRecoveries).mockRejectedValue("nope");
  render(<InterruptedRecordings refreshToken={0} onRecovered={vi.fn()} />);
  expect((await screen.findByRole("alert")).textContent).toBe("Parello could not look for interrupted recordings.");
});
