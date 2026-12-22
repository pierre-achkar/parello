import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { nativeBridge } from "../dictation/nativeBridge";
import type { ModelsOverview } from "../types";
import { ModelPicker } from "./ModelPicker";
import { overview } from "./modelsFixture";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const renderPicker = () => render(<ModelPicker onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} />);

it("offers one download covering all three speech roles and keeps Local AI separate", async () => {
  const data = overview();
  const op = {
    ...data.operation, status: "downloading" as const, phase: "downloading" as const,
    model: data.roles[0].effective.model, request_id: "shared-download",
  };
  vi.spyOn(api, "getModels").mockResolvedValueOnce(data).mockResolvedValue({
    ...data, operation: { ...op, status: "idle", phase: "cancelled" },
  });
  const download = vi.spyOn(api, "downloadModel").mockResolvedValue(op);
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue(data.operation);
  const user = userEvent.setup();
  renderPicker();
  expect(await screen.findByText(/One download for dictation, live drafts, and final transcripts/)).toBeTruthy();
  expect(screen.getByText("Not downloaded · 2.5 GB")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: /speech/i })).toBeNull();
  expect(screen.getByRole("combobox", { name: "Local AI model" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Download" }));
  expect(download).toHaveBeenCalledWith("dictation");
  await user.click(await screen.findByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledWith("shared-download");
  expect(await screen.findByRole("button", { name: "Retry download" })).toBeTruthy();
});

it("reports missing runtime without offering a different speech model", async () => {
  const data = overview();
  data.roles[0].options[0].runtime_available = false;
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  renderPicker();
  expect(await screen.findByText("Speech runtime not installed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
});

it("lists the speaker model with its install state", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue({ ...overview(), speaker_pack: { status: "ready" } });
  renderPicker();
  expect(await screen.findByText("Speaker labels · pyannote Community-1")).toBeTruthy();
  expect(screen.getByText("Installed")).toBeTruthy();
});

/** The overview while the shared speech model is being downloaded by an earlier visit. */
function downloading(): ModelsOverview {
  const data = overview();
  return { ...data, operation: { ...data.operation, status: "downloading", phase: "downloading",
    model: data.roles[0].effective.model, request_id: "earlier", downloaded_bytes: 1_000, total_bytes: 4_000 } };
}

it("picks up a download that is already running and follows it to the end", async () => {
  const running = downloading();
  const done = overview();
  done.roles[0].options[0] = { ...done.roles[0].options[0], ready: true };
  vi.spyOn(api, "getModels").mockResolvedValueOnce(running)
    .mockResolvedValue({ ...done, operation: { ...running.operation, status: "ready", phase: "ready" } });
  vi.spyOn(api, "getDictationModelDownload")
    .mockResolvedValueOnce({ ...running.operation, downloaded_bytes: 3_000 })
    .mockResolvedValue({ ...running.operation, status: "ready", phase: "ready" });
  const start = vi.spyOn(api, "downloadModel");
  renderPicker();
  expect(await screen.findByText(/25%/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  expect(await screen.findByText(/75%/, undefined, { timeout: 3000 })).toBeTruthy();
  expect(await screen.findByText("Ready on this Mac · 2.5 GB", undefined, { timeout: 3000 })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Cancel download" })).toBeNull();
  expect(start).not.toHaveBeenCalled();
}, 10_000);

it("cancels a download that an earlier visit started", async () => {
  const running = downloading();
  vi.spyOn(api, "getModels").mockResolvedValueOnce(running)
    .mockResolvedValue({ ...running, operation: { ...running.operation, status: "idle", phase: "cancelled" } });
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue(running.operation);
  const user = userEvent.setup();
  renderPicker();
  await user.click(await screen.findByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("earlier");
  expect(await screen.findByRole("button", { name: "Retry download" })).toBeTruthy();
});

it("warns before a download that does not fit, until there is space", async () => {
  const full = overview();
  full.roles[0].options[0] = { ...full.roles[0].options[0], disk_warning: "It needs 2.5 GB, and 1 GB is free on this Mac." };
  const load = vi.spyOn(api, "getModels").mockResolvedValue(full);
  const reveal = vi.spyOn(nativeBridge, "openOutputFolder").mockResolvedValue({ revealed: true });
  const user = userEvent.setup();
  renderPicker();
  expect(await screen.findByText("Not enough space for Parakeet TDT v3")).toBeTruthy();
  expect(screen.getByText("It needs 2.5 GB, and 1 GB is free on this Mac.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Show in Finder" }));
  expect(reveal).toHaveBeenCalledExactlyOnceWith();
  load.mockResolvedValue(overview());
  act(() => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(screen.queryByText("Not enough space for Parakeet TDT v3")).toBeNull());
});

it("does not mention space once the model is here", async () => {
  const data = overview();
  data.roles[0].options[0] = { ...data.roles[0].options[0], ready: true, disk_warning: "It needs 2.5 GB, and 1 GB is free on this Mac." };
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  renderPicker();
  expect(await screen.findByText("Ready on this Mac · 2.5 GB")).toBeTruthy();
  expect(screen.queryByText(/It needs/)).toBeNull();
});

it("shows Ollama as offline until it runs again", async () => {
  const load = vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: { ready: false, runtime: "unreachable", model_status: "unknown" } }));
  const user = userEvent.setup();
  renderPicker();
  const row = (await screen.findByText("Local AI model · Qwen 3.5 4B")).closest(".list-row") as HTMLElement;
  expect(within(row).getByText("Ollama isn’t running right now.")).toBeTruthy();
  expect(row.querySelector(".pill--warn")?.textContent).toBe("Offline");
  await user.click(within(row).getByRole("button", { name: "Test again" }));
  expect(load).toHaveBeenCalledTimes(2);
  load.mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable", model_status: "installed" } }));
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByText("Ready in Ollama")).toBeTruthy();
  expect(screen.queryByText("Offline")).toBeNull();
});

it("keeps a failed save on screen while it looks for Ollama", async () => {
  const load = vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: { ready: false, runtime: "unreachable" } }));
  vi.spyOn(api, "updateDictationPreferences").mockRejectedValue(new Error("Disk is read-only."));
  const user = userEvent.setup();
  render(<ModelPicker onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} onPreferencesChanged={vi.fn()} />);
  await user.selectOptions(await screen.findByRole("combobox", { name: "Dictation cleanup" }), "off");
  expect((await screen.findByRole("alert")).textContent).toBe("Disk is read-only.");
  const before = load.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(load.mock.calls.length).toBe(before + 1);
  expect(screen.getByRole("alert").textContent).toBe("Disk is read-only.");
});

it("says how fast the local model answered", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable" } }));
  vi.spyOn(api, "testLocalModel").mockResolvedValue({ ok: true, model: "qwen3.5:4b", elapsed_ms: 840, message: "" });
  const user = userEvent.setup();
  renderPicker();
  await user.click(await screen.findByRole("button", { name: "Test" }));
  expect(await screen.findByText("Ready in Ollama · answered in 0.8 s")).toBeTruthy();
  vi.mocked(api.testLocalModel).mockResolvedValue({ ok: false, model: "qwen3.5:4b", elapsed_ms: 15_000, message: "The model did not answer." });
  await user.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByText("The model did not answer.")).toBeTruthy();
});
