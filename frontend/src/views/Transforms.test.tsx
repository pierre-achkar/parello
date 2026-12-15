import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities, Transform } from "../types";
import { Transforms } from "./Transforms";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const presets: Transform[] = [
  { id: "minimal-cleanup", name: "Minimal cleanup", prompt: "Keep the original wording.", is_builtin: true },
  { id: "concise-rewrite", name: "Concise rewrite", prompt: "Make it clear and concise.", is_builtin: true },
  { id: "careful", name: "Careful edit", prompt: "Keep my tone.", is_builtin: false },
];

const capabilities: DictationCapabilities = {
  stt: {
    status: "ready", backend: "parakeet", model: "parakeet-local", cached: true,
    profile: "accurate", language: "auto", language_compatible: true,
    partials: false, error: null,
  },
  cleanup: {
    status: "unavailable", model: "qwen3.5:4b", size_bytes: null,
    context_length: null, error: "The selected local model is not installed.",
    latency_profile: null,
    memory_profile: null,
  },
};

const preferences: DictationPreferences = {
  version: 1, setup_version: 1, setup_skipped: false, history_enabled: true,
  audio_retention: "never", language: "auto", stt_profile: "accurate",
  cleanup_enabled: true, local_model: "qwen3.5:4b",
};

function setup(localCapabilities: DictationCapabilities = capabilities) {
  vi.spyOn(api, "listTransforms").mockResolvedValue({
    transforms: presets, selected_transform_id: "minimal-cleanup",
  });
  const loadPreferences = vi.spyOn(api, "getDictationPreferences");
  const loadCapabilities = vi.spyOn(api, "dictationCapabilities");
  const user = userEvent.setup();
  const onPreferencesChanged = vi.fn();
  const onCapabilitiesChanged = vi.fn();
  render(<Transforms preferences={preferences} capabilities={localCapabilities}
    preferencesError="" capabilitiesError="" onRetryPreferences={vi.fn()}
    onRetryCapabilities={vi.fn()} onPreferencesChanged={onPreferencesChanged}
    onCapabilitiesChanged={onCapabilitiesChanged} />);
  expect(loadPreferences).not.toHaveBeenCalled();
  expect(loadCapabilities).not.toHaveBeenCalled();
  return { user, onPreferencesChanged, onCapabilitiesChanged };
}

it("creates and selects a custom Transform with one save", async () => {
  const { user } = setup();
  const created: Transform = {
    id: "new-custom", name: "Email", prompt: "Write a concise email.", is_builtin: false,
  };
  const add = vi.spyOn(api, "addTransform").mockResolvedValue(created);
  const select = vi.spyOn(api, "selectTransform").mockRejectedValue(new Error("selection save failed"));

  await user.click(await screen.findByRole("button", { name: "New rewrite" }));
  await user.type(screen.getByLabelText("Name"), created.name);
  await user.type(screen.getByLabelText("Instructions"), created.prompt);
  await user.click(screen.getByRole("button", { name: "Create rewrite" }));

  expect(add).toHaveBeenCalledWith(created.name, created.prompt);
  expect(select).not.toHaveBeenCalled();
  expect((await screen.findByRole("button", { name: /Email/ })).getAttribute("aria-pressed")).toBe("true");
});

it("shows built-in instructions read-only and offers no save or delete", async () => {
  setup();
  const prompt = await screen.findByLabelText("Instructions") as HTMLTextAreaElement;

  expect(prompt.readOnly).toBe(true);
  expect(prompt.value).toBe("Keep the original wording.");
  expect(screen.getByText("Built-in instructions can’t be edited. Create a new rewrite to write your own.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete transform" })).toBeNull();
  expect(screen.getAllByText("Built in")).toHaveLength(2);
});

it("keeps edits local until Save and restores the persisted prompt on Cancel", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateTransform");
  vi.spyOn(api, "selectTransform").mockResolvedValue({ selected_transform_id: "careful" });
  await user.click(await screen.findByRole("button", { name: /Careful edit/ }));
  const prompt = await screen.findByLabelText("Instructions");
  await vi.waitFor(() => expect((prompt as HTMLTextAreaElement).readOnly).toBe(false));

  await user.clear(prompt);
  await user.type(prompt, "An unsaved rewrite.");
  expect(screen.getByText("Unsaved changes")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));

  expect(update).not.toHaveBeenCalled();
  expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value)
    .toBe("Keep my tone.");
});

it("saves a changed prompt explicitly and reports backend validation errors inline", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateTransform").mockRejectedValueOnce(
    new Error("Transform prompt must be 2,000 characters or fewer."),
  );
  vi.spyOn(api, "selectTransform").mockResolvedValue({ selected_transform_id: "careful" });
  await user.click(await screen.findByRole("button", { name: /Careful edit/ }));
  const prompt = await screen.findByLabelText("Instructions");
  await vi.waitFor(() => expect((prompt as HTMLTextAreaElement).readOnly).toBe(false));
  await user.clear(prompt);
  await user.type(prompt, "A concise email.");
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  expect(update).toHaveBeenCalledWith("careful", "Careful edit", "A concise email.");
  expect((await screen.findByRole("alert")).textContent).toContain("2,000 characters");
  expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("A concise email.");
});

it("persists the selected preset and shows dictation readiness without disabling auto-apply", async () => {
  const { user, onPreferencesChanged } = setup();
  vi.spyOn(api, "selectTransform").mockResolvedValue({ selected_transform_id: "concise-rewrite" });
  const updatePrefs = vi.spyOn(api, "updateDictationPreferences").mockResolvedValue({
    version: 1, setup_version: 0, setup_skipped: false, history_enabled: true, audio_retention: "never", language: "auto",
    stt_profile: "accurate", cleanup_enabled: false, local_model: "qwen3.5:4b",
  });

  await user.click(await screen.findByRole("button", { name: /Concise rewrite/ }));
  expect(api.selectTransform).toHaveBeenCalledWith("concise-rewrite");
  expect(await screen.findByText("The selected local model is not installed.")).toBeTruthy();
  expect(screen.getByText("Parakeet")).toBeTruthy();
  expect(screen.getByText("Needs setup")).toBeTruthy();

  const toggle = screen.getByRole("switch", { name: "Automatically apply selected rewrite" });
  expect((toggle as HTMLInputElement).disabled).toBe(false);
  await user.click(toggle);
  expect(updatePrefs).toHaveBeenCalledWith({ cleanup_enabled: false });
  expect(onPreferencesChanged).toHaveBeenCalledWith(expect.objectContaining({ cleanup_enabled: false }));
});

it("does not report all models ready when speech recognition is unavailable", async () => {
  setup({
    ...capabilities,
    stt: { ...capabilities.stt, status: "unavailable", language_compatible: false,
      error: "No compatible speech model is installed." },
    cleanup: { ...capabilities.cleanup, status: "ready", size_bytes: 3_300_000_000,
      context_length: 8192, error: null, memory_profile: null },
  });

  expect(await screen.findByText("Needs setup")).toBeTruthy();
});

it("shows the benchmark memory profile with its measurement limits", async () => {
  setup({
    ...capabilities,
    cleanup: {
      ...capabilities.cleanup,
      status: "ready",
      size_bytes: 3_300_000_000,
      context_length: 8192,
      error: null,
      memory_profile: {
        label: "M4 Pro measured residency",
        hardware: "Apple M4 Pro · 24 GB unified memory",
        combined_rss: "4.38 GiB at the STT snapshot",
        note: "Process RSS is not a complete RAM requirement.",
      },
    },
  });

  expect(await screen.findByText("4.38 GiB at the STT snapshot")).toBeTruthy();
  expect(screen.getByText("Process RSS is not a complete RAM requirement.")).toBeTruthy();
});

it("requires an explicit replacement before deleting the active custom Transform", async () => {
  const { user } = setup();
  vi.spyOn(api, "selectTransform").mockResolvedValue({ selected_transform_id: "careful" });
  vi.spyOn(api, "deleteTransform").mockResolvedValue({ ok: true });
  await user.click(await screen.findByRole("button", { name: /Careful edit/ }));
  await user.click(screen.getByRole("button", { name: "Delete transform" }));

  const dialog = await screen.findByRole("dialog", { name: "Delete Careful edit" });
  expect(within(dialog).getByLabelText("Replace with")).toBeTruthy();
  await user.selectOptions(within(dialog).getByLabelText("Replace with"), "concise-rewrite");
  await user.click(within(dialog).getByRole("button", { name: "Delete transform" }));

  expect(api.deleteTransform).toHaveBeenCalledWith("careful", "concise-rewrite");
});

it("restores a previously edited built-in Transform to its default", async () => {
  const { user } = setup();
  const reset = vi.spyOn(api, "resetTransform").mockResolvedValue({
    ...presets[0], prompt: "Default wording.",
  });

  await user.click(await screen.findByRole("button", { name: "Restore Default" }));

  expect(reset).toHaveBeenCalledWith("minimal-cleanup");
  expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("Default wording.");
});
