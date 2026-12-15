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

  expect((await screen.findByRole("alert")).textContent).toMatch(/audio has been left in place/i);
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

  expect(await screen.findByText(/Microphone: missing audio from 1:01\.000 to 1:02\.000/i)).toBeTruthy();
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

  await userEvent.click(await screen.findByRole("button", { name: "Discard" }));

  await waitFor(() => expect(api.discardLiveRecovery).toHaveBeenCalledWith("empty-attempt"));
  expect(screen.queryByRole("button", { name: "Recover recording" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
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
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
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

  await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(screen.getByText(/permanently delete this recording and its saved audio/i)).toBeTruthy();
  expect(api.discardLiveRecovery).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Confirm discard" }));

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

  await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(screen.getByText(/saved audio cannot be checked/i)).toBeTruthy();
  expect(api.discardLiveRecovery).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Confirm discard" }));

  await waitFor(() => expect(api.discardLiveRecovery).toHaveBeenCalledWith("unreadable-attempt"));
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
});
