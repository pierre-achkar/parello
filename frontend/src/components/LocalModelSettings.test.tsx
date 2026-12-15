import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { LocalModelSettings } from "./LocalModelSettings";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities } from "../types";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const preferences: DictationPreferences = {
  version: 1, setup_version: 0, setup_skipped: false,
  history_enabled: true, audio_retention: "never", language: "auto",
  stt_profile: "accurate", cleanup_enabled: true, local_model: "qwen3.5:4b",
};
const unavailable: DictationCapabilities = {
  stt: { status: "unavailable", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3", cached: false, profile: "accurate", language: "auto", language_compatible: true, partials: false, error: "The selected speech model is not fully cached." },
  cleanup: { status: "unavailable", model: "qwen3.5:4b", size_bytes: null, context_length: null, error: "Ollama is unavailable.", latency_profile: null, memory_profile: null },
};
const ready: DictationCapabilities = {
  ...unavailable,
  stt: { ...unavailable.stt, status: "ready", cached: true, error: null },
};

const idlePreparation = {
  status: "idle" as const, backend: null, model: null, error: null,
};

it("starts a speech model download only when the user requests it", async () => {
  const changed = vi.fn();
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(idlePreparation);
  vi.spyOn(api, "downloadModel").mockResolvedValue({ status: "ready", backend: "parakeet", model: unavailable.stt.model, error: null });
  vi.spyOn(api, "dictationCapabilities").mockResolvedValue(ready);
  render(<LocalModelSettings preferences={preferences} capabilities={unavailable}
    onRetryCapabilities={async () => changed(await api.dictationCapabilities())}
    onPreferencesChanged={vi.fn()} onCapabilitiesChanged={changed} />);

  await userEvent.click(await screen.findByRole("button", { name: "Download speech model" }));

  expect(api.downloadModel).toHaveBeenCalledOnce();
  expect(api.downloadModel).toHaveBeenCalledWith("dictation");
  expect(changed).toHaveBeenCalledWith(ready);
});

it("cancels the explicit dictation preparation by its request ID", async () => {
  const operation = {
    status: "downloading" as const,
    backend: "parakeet",
    model: unavailable.stt.model,
    error: null,
    request_id: "dictation-request-1",
    role: "dictation" as const,
    revision: null,
    phase: "downloading" as const,
    downloaded_bytes: null,
    total_bytes: null,
    bytes_per_sec: null,
  };
  vi.spyOn(api, "downloadModel").mockResolvedValue(operation);
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue({
    ...operation,
    status: "idle",
    phase: "cancelled",
  });
  const user = userEvent.setup();
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(idlePreparation);
  render(<LocalModelSettings preferences={preferences} capabilities={unavailable}
    onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} onPreferencesChanged={vi.fn()}
    onCapabilitiesChanged={vi.fn()} />);

  await user.click(await screen.findByRole("button", { name: "Download speech model" }));
  await user.click(await screen.findByRole("button", { name: "Cancel model preparation" }));

  expect(cancel).toHaveBeenCalledWith("dictation-request-1");
});

it("restores and can cancel an active dictation preparation after reopening Settings", async () => {
  const operation = {
    status: "downloading" as const,
    backend: "parakeet",
    model: unavailable.stt.model,
    error: null,
    request_id: "dictation-request-reopened",
    role: "dictation" as const,
    revision: "a".repeat(40),
    phase: "downloading" as const,
    downloaded_bytes: 50,
    total_bytes: 100,
    bytes_per_sec: 25,
  };
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(operation);
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue({
    ...operation, status: "idle", phase: "cancelled",
  });
  const user = userEvent.setup();
  render(<LocalModelSettings preferences={preferences} capabilities={unavailable}
    onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} onPreferencesChanged={vi.fn()}
    onCapabilitiesChanged={vi.fn()} />);

  const cancelButton = await screen.findByRole("button", { name: "Cancel model preparation" });
  expect(screen.getByText("50% downloaded.", { exact: false })).toBeTruthy();
  await user.click(cancelButton);

  expect(cancel).toHaveBeenCalledWith("dictation-request-reopened");
});

it("shows a retry action when local model capabilities cannot be read", async () => {
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(idlePreparation);
  const retry = vi.fn().mockResolvedValue(undefined);
  render(<LocalModelSettings preferences={preferences} capabilities={null}
    capabilitiesError="Local model status is unavailable." onRetryCapabilities={retry}
    onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()} />);

  expect(screen.getByText("Model status unavailable")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Local model status is unavailable.");
  await userEvent.click(screen.getByRole("button", { name: "Retry model status" }));
  expect(retry).toHaveBeenCalledOnce();
});

it("refreshes capabilities after a cleanup toggle while an earlier read may be pending", async () => {
  const user = userEvent.setup();
  const retry = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(api, "updateDictationPreferences").mockResolvedValue({
    ...preferences,
    cleanup_enabled: false,
  });
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(idlePreparation);
  render(<LocalModelSettings preferences={preferences} capabilities={null}
    onRetryCapabilities={retry} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()} />);

  await user.click(screen.getByRole("switch", { name: "Automatically apply selected rewrite" }));

  expect(api.updateDictationPreferences).toHaveBeenCalledWith({ cleanup_enabled: false });
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
});
