import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities, Transform } from "../types";
import { Toasts } from "../components/ui/Toast";
import { Transforms } from "./Transforms";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const builtinPrompt = "Keep the original wording.";

const presets: Transform[] = [
  { id: "minimal-cleanup", name: "Minimal cleanup", prompt: builtinPrompt, is_builtin: true },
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

function setup(options: {
  capabilities?: DictationCapabilities | null; capabilitiesError?: string;
  preferences?: DictationPreferences | null; preferencesError?: string;
  transforms?: Transform[]; selected?: string;
} = {}) {
  vi.spyOn(api, "listTransforms").mockResolvedValue({
    transforms: options.transforms ?? presets,
    selected_transform_id: options.selected ?? "minimal-cleanup",
  });
  vi.spyOn(api, "selectTransform").mockImplementation(async (id) => ({ selected_transform_id: id }));
  const user = userEvent.setup();
  const props = {
    onRetryPreferences: vi.fn(async () => {}), onRetryCapabilities: vi.fn(async () => {}),
    onPreferencesChanged: vi.fn(), onOpenModels: vi.fn(),
  };
  render(<><Transforms
    preferences={options.preferences === undefined ? preferences : options.preferences}
    capabilities={options.capabilities === undefined ? capabilities : options.capabilities}
    preferencesError={options.preferencesError ?? ""} capabilitiesError={options.capabilitiesError ?? ""}
    {...props} /><Toasts /></>);
  return { user, ...props };
}

const row = (name: RegExp) => screen.getByRole("button", { name });
const findRow = (name: RegExp) => screen.findByRole("button", { name });
const instructions = () => screen.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement;
const discard = () => screen.queryByRole("dialog", { name: "Discard your changes?" });
/** The check mark marks the rewrite in use. */
const inUse = () => document.querySelector(".rw-check")?.closest("button")?.querySelector(".list-title")?.textContent;

async function editCustom(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await findRow(/Careful edit/));
  vi.mocked(api.selectTransform).mockClear();
  await user.type(instructions(), " More.");
}

it("shows a built-in read-only, with no save or delete", async () => {
  setup();
  expect(await screen.findByRole("heading", { name: "Minimal cleanup" })).toBeTruthy();
  expect(instructions().readOnly).toBe(true);
  expect(instructions().value).toBe(builtinPrompt);
  expect(screen.getByText("Built-in instructions can’t be edited. Duplicate this rewrite to make your own version.")).toBeTruthy();
  expect(screen.getByText("Built in · In use")).toBeTruthy();
  expect(screen.getByText("26 / 2,000")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete rewrite" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Restore Default" })).toBeNull();
});

it("duplicates a built-in, selects the copy and leaves the original alone", async () => {
  const { user } = setup();
  const add = vi.spyOn(api, "addTransform").mockResolvedValue({
    id: "copy", name: "Minimal cleanup (my version)", prompt: builtinPrompt, is_builtin: false,
  });
  const update = vi.spyOn(api, "updateTransform");
  await user.click(await findRow(/Duplicate and edit/));
  expect(add).toHaveBeenCalledWith("Minimal cleanup (my version)", builtinPrompt);
  expect(update).not.toHaveBeenCalled();
  expect(row(/my version/).getAttribute("aria-pressed")).toBe("true");
  expect(inUse()).toBe("Minimal cleanup (my version)");
  expect((screen.getByRole("textbox", { name: "Rewrite name" }) as HTMLInputElement).value)
    .toBe("Minimal cleanup (my version)");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Rewrite name" }));
});

it("stores nothing for a new rewrite until Save, and needs both fields", async () => {
  const { user } = setup();
  const add = vi.spyOn(api, "addTransform").mockResolvedValue({
    id: "email", name: "Email", prompt: "Write an email.", is_builtin: false,
  });
  await user.click(await findRow(/New rewrite/));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Rewrite name" }));
  const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await user.type(screen.getByRole("textbox", { name: "Rewrite name" }), "Email{Enter}");
  expect(save().disabled).toBe(true);
  expect(add).not.toHaveBeenCalled();
  await user.type(instructions(), "Write an email.");
  await user.click(save());
  expect(add).toHaveBeenCalledWith("Email", "Write an email.");
  expect(api.selectTransform).not.toHaveBeenCalled();
  expect(inUse()).toBe("Email");
  expect(screen.getByText("Rewrite saved")).toBeTruthy();
  expect(document.activeElement).toBe(row(/^Email/));
});

it("asks before unsaved edits are lost", async () => {
  const { user } = setup();
  await editCustom(user);
  await user.click(row(/Minimal cleanup/));
  expect(discard()).toBeTruthy();
  expect(api.selectTransform).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(instructions().value).toBe("Keep my tone. More.");

  await user.click(row(/New rewrite/));
  expect(discard()).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(instructions().value).toBe("Keep my tone. More.");

  await user.click(row(/Minimal cleanup/));
  await user.click(within(discard()!).getByRole("button", { name: "Discard" }));
  expect(api.selectTransform).toHaveBeenCalledWith("minimal-cleanup");
});

it("Discard brings back the saved text", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateTransform");
  await editCustom(user);
  await user.click(screen.getByRole("button", { name: "Discard" }));
  expect(instructions().value).toBe("Keep my tone.");
  expect(update).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Rewrite name" }));
});

it("keeps the typed text and shows why when saving fails", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateTransform").mockRejectedValue(
    new Error("Transform prompt must be 2,000 characters or fewer."));
  await editCustom(user);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(update).toHaveBeenCalledWith("careful", "Careful edit", "Keep my tone. More.");
  expect((await screen.findByRole("alert")).textContent).toContain("2,000 characters");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
  expect(instructions().value).toBe("Keep my tone. More.");
});

it("ends with the last clicked row in use when the first request answers late", async () => {
  const { user } = setup();
  let release!: () => void;
  const sent: string[] = [];
  vi.mocked(api.selectTransform).mockImplementation((id) => {
    sent.push(id);
    return id === "careful"
      ? new Promise((resolve) => { release = () => resolve({ selected_transform_id: id }); })
      : Promise.resolve({ selected_transform_id: id });
  });
  await user.click(await findRow(/Careful edit/));
  await user.click(row(/Concise rewrite/));
  release();
  await vi.waitFor(() => expect(inUse()).toBe("Concise rewrite"));
  expect(sent).toEqual(["careful", "concise-rewrite"]);
});

it("ends with the last clicked row in use when the first request fails", async () => {
  const { user } = setup();
  vi.mocked(api.selectTransform).mockImplementationOnce(async () => { throw new Error("No."); });
  await user.click(await findRow(/Careful edit/));
  await user.click(row(/Concise rewrite/));
  await vi.waitFor(() => expect(inUse()).toBe("Concise rewrite"));
  expect(screen.queryByText("No.")).toBeNull();
});

it("shows why a row could not be taken into use, keeps the old one, and lets the click retry", async () => {
  const { user } = setup();
  vi.mocked(api.selectTransform).mockImplementationOnce(async () => { throw new Error("Could not select."); });
  await user.click(await findRow(/Careful edit/));
  expect(await screen.findByText("Could not select.")).toBeTruthy();
  expect(inUse()).toBe("Minimal cleanup");
  expect(screen.getByText("Custom", { selector: ".rw-detail__meta" })).toBeTruthy();
  await user.click(row(/Careful edit/));
  await vi.waitFor(() => expect(inUse()).toBe("Careful edit"));
  expect(screen.queryByText("Could not select.")).toBeNull();
});

it("deletes the rewrite in use and falls back to Minimal cleanup", async () => {
  const { user } = setup({ selected: "careful" });
  const remove = vi.spyOn(api, "deleteTransform").mockRejectedValueOnce(new Error("Could not delete."))
    .mockResolvedValue({ ok: true });
  await user.click(await findRow(/Delete rewrite/));
  const dialog = screen.getByRole("dialog", { name: "Delete this rewrite?" });
  expect(dialog.textContent).toContain("“Careful edit” will be removed.");
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect(await within(dialog).findByText("Could not delete.")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect(remove).toHaveBeenCalledWith("careful", "minimal-cleanup");
  expect(screen.queryByRole("button", { name: /Careful edit/ })).toBeNull();
  expect(inUse()).toBe("Minimal cleanup");
  expect(screen.getByText("Rewrite deleted")).toBeTruthy();
  expect(document.activeElement).toBe(row(/^Minimal cleanup/));
});

it("deletes a rewrite that is not in use without a replacement", async () => {
  const { user } = setup();
  vi.mocked(api.selectTransform).mockRejectedValue(new Error("No."));
  const remove = vi.spyOn(api, "deleteTransform").mockResolvedValue({ ok: true });
  await user.click(await findRow(/Careful edit/));
  await user.click(row(/Delete rewrite/));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(remove).toHaveBeenCalledWith("careful", undefined);
});

it("stays usable when the rewrite in use no longer exists", async () => {
  setup({ selected: "gone" });
  expect(await screen.findByRole("heading", { name: "Minimal cleanup" })).toBeTruthy();
  expect(inUse()).toBe("Minimal cleanup");
});

it("restores a previously edited built-in to its default", async () => {
  const { user } = setup({ transforms: [{ ...presets[0], edited: true }, ...presets.slice(1)] });
  const reset = vi.spyOn(api, "resetTransform").mockResolvedValue({ ...presets[0], prompt: "Default wording." });
  await user.click(await findRow(/Restore Default/));
  expect(reset).toHaveBeenCalledWith("minimal-cleanup");
  expect(instructions().value).toBe("Default wording.");
  expect(screen.queryByRole("button", { name: "Restore Default" })).toBeNull();
});

it("turns automatic rewriting off and says so", async () => {
  const { user, onPreferencesChanged } = setup();
  const save = vi.spyOn(api, "updateDictationPreferences")
    .mockResolvedValue({ ...preferences, cleanup_mode: "off", cleanup_enabled: false });
  await user.click(await screen.findByRole("switch", { name: "Apply the rewrite in use to every dictation" }));
  expect(save).toHaveBeenCalledWith({ cleanup_mode: "off" });
  expect(onPreferencesChanged).toHaveBeenCalledWith(expect.objectContaining({ cleanup_enabled: false }));
  expect(screen.getByText("Rewrites are now applied only when you ask")).toBeTruthy();
});

it("turns automatic rewriting back on", async () => {
  const { user } = setup({ preferences: { ...preferences, cleanup_enabled: false } });
  const save = vi.spyOn(api, "updateDictationPreferences").mockResolvedValue(preferences);
  expect(await screen.findByText("To use a rewrite, select text in any app, right-click the Flow Bar and choose “Rewrite selection”.")).toBeTruthy();
  expect(await screen.findByText(/· Selected/)).toBeTruthy();
  expect(screen.queryByText(/In use/)).toBeNull();
  await user.click(screen.getByRole("switch"));
  expect(save).toHaveBeenCalledWith({ cleanup_mode: "minimal" });
});

it("locks the switch while saving, and frees it unchanged when it cannot be saved", async () => {
  const { user, onPreferencesChanged } = setup();
  let fail!: (reason: Error) => void;
  vi.spyOn(api, "updateDictationPreferences").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const auto = await screen.findByRole("switch", { name: "Apply the rewrite in use to every dictation" }) as HTMLInputElement;
  await user.click(auto);
  expect(auto.disabled).toBe(true);
  fail(new Error("Could not save."));
  expect(await screen.findByText("Could not save.")).toBeTruthy();
  expect([auto.disabled, auto.checked]).toEqual([false, true]);
  expect(onPreferencesChanged).not.toHaveBeenCalled();
});

const cleanupIs = (patch: Partial<DictationCapabilities["cleanup"]>) =>
  ({ capabilities: { ...capabilities, cleanup: { ...capabilities.cleanup, ...patch } } });

it("warns when the cleanup model is not installed and leads to Models", async () => {
  const { user, onOpenModels } = setup(cleanupIs({ runtime: "reachable", model_status: "missing" }));
  expect(await screen.findByText("Local AI model not downloaded")).toBeTruthy();
  expect(screen.getByText("The local AI model isn’t downloaded yet, so rewrites can’t run.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open Models" }));
  expect(onOpenModels).toHaveBeenCalledOnce();
});

it("does not call the model missing when only Ollama is not running", async () => {
  const { user, onOpenModels, onRetryCapabilities } = setup(cleanupIs({ runtime: "unreachable", model_status: "unknown", error: "Ollama is not reachable locally." }));
  expect(await screen.findByText("Local AI isn’t running right now")).toBeTruthy();
  expect(screen.getByText("Rewrites pause until it is back.")).toBeTruthy();
  expect(screen.queryByText("Local AI model not downloaded")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open Models" }));
  expect(onOpenModels).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Test again" }));
  expect(onRetryCapabilities).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("focus")); // back from starting Ollama
  expect(onRetryCapabilities).toHaveBeenCalledTimes(2);
});

it("gives the reason when an installed model cannot be used", async () => {
  setup(cleanupIs({ runtime: "reachable", model_status: "unknown", error: "Remote models are not used." }));
  expect(await screen.findByText("The local AI model can’t be used")).toBeTruthy();
  expect(screen.getByText("qwen3.5:4b. Remote models are not used.")).toBeTruthy();
});

it("says when the instructions are sent to the model", async () => {
  const { user } = setup();
  await user.click(await findRow(/Careful edit/));
  expect(screen.getByText("Parello sends these instructions to your local model with each dictation.")).toBeTruthy();
  cleanup();
  const off = setup({ preferences: { ...preferences, cleanup_mode: "off", cleanup_enabled: false } });
  await off.user.click(await findRow(/Careful edit/));
  expect(screen.getByText("Parello sends these instructions to your local model only when you ask for a rewrite.")).toBeTruthy();
  expect(screen.queryByText(/with each dictation/)).toBeNull();
});

it("names the cleanup model when it is ready", async () => {
  const { user, onOpenModels } = setup({
    capabilities: { ...capabilities, cleanup: { ...capabilities.cleanup, status: "ready", error: null } },
  });
  expect((await screen.findByText("qwen3.5:4b")).parentElement?.textContent).toBe("Local AI model qwen3.5:4b");
  expect(screen.getByText("Ready")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Change in Settings" }));
  expect(onOpenModels).toHaveBeenCalledOnce();
});

it("offers a retry when settings and model status cannot be loaded", async () => {
  const { user, onRetryPreferences, onRetryCapabilities } = setup({
    preferences: null, preferencesError: "No settings.", capabilities: null, capabilitiesError: "No status.",
  });
  await user.click((await screen.findAllByRole("button", { name: "Try again" }))[0]);
  await user.click(screen.getAllByRole("button", { name: "Try again" })[1]);
  expect(screen.getByText("No settings.")).toBeTruthy();
  expect(screen.getByText("No status.")).toBeTruthy();
  expect(onRetryPreferences).toHaveBeenCalledOnce();
  expect(onRetryCapabilities).toHaveBeenCalledOnce();
});

it("starts a new rewrite when the list could not be loaded", async () => {
  const { user } = setup();
  cleanup();
  vi.mocked(api.listTransforms).mockRejectedValue(new Error("No list."));
  render(<Transforms preferences={preferences} capabilities={capabilities} preferencesError="" capabilitiesError=""
    onRetryPreferences={vi.fn()} onRetryCapabilities={vi.fn()} onPreferencesChanged={vi.fn()} onOpenModels={vi.fn()} />);
  await screen.findByText("No list.");
  await user.click(row(/New rewrite/));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Rewrite name" }));
});

it("says rewrites need the model when every dictation is rewritten and it is missing", () => {
  setup({ capabilities: { ...capabilities, cleanup: { ...capabilities.cleanup, model_status: "missing" } } });
  expect(screen.getByText("Rewrites need the local AI model. Until it is downloaded, dictation is inserted exactly as recognized.")).toBeTruthy();
  expect(screen.queryByText("Each dictation is cleaned with the rewrite marked “In use”.")).toBeNull();
});

it("describes the rewrite in use once the model is ready", () => {
  setup({ capabilities: { ...capabilities, cleanup: { ...capabilities.cleanup, status: "ready", model_status: "installed" } } });
  expect(screen.getByText("Each dictation is cleaned with the rewrite marked “In use”.")).toBeTruthy();
  expect(screen.queryByText(/^Rewrites need the local AI model/)).toBeNull();
});
