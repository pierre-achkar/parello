import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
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
