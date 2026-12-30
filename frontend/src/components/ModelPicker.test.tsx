import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { nativeBridge } from "../dictation/nativeBridge";
import { KEEP_RUNNING } from "../models/preparationState";
import type { LocalModelCheck, LocalModelInstall, ModelsOverview } from "../types";
import { ModelPicker } from "./ModelPicker";
import { overview } from "./modelsFixture";

// No size from Ollama's site unless a test says otherwise, so the catalog label shows.
beforeEach(() => { vi.spyOn(api, "checkLocalModel").mockRejectedValue(new Error("offline")); });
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
  expect(await screen.findByText("Needed to write down meetings and type what you dictate.")).toBeTruthy();
  expect(screen.getByText("Not downloaded · 2.5 GB")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: /speech/i })).toBeNull();
  expect(screen.getByRole("combobox", { name: "Local AI model" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Download" }));
  expect(download).toHaveBeenCalledWith("dictation");
  await user.click(await screen.findByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledWith("shared-download");
  expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
});

it("reports missing runtime without offering a different speech model", async () => {
  const data = overview();
  data.roles[0].options[0].runtime_available = false;
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  renderPicker();
  expect(await screen.findByText("Speech recognition isn’t available in this installation. Reinstall Parello.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
});

it("lists the speaker model with its install state", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  render(<ModelPicker onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} speakers={{ status: "ready", download: vi.fn() }} />);
  expect(await screen.findByText("Speaker labels · pyannote Community-1")).toBeTruthy();
  expect(screen.getByText("Ready on this Mac")).toBeTruthy();
});

it.each([
  ["ready", "Ready on this Mac", false],
  ["downloading", "Downloading…", false],
  ["missing", "Not downloaded · 33 MB", true],
  ["failed", "Download failed. Press Download to try again.", true],
] as const)("shows speaker labels that are %s", async (status, text, offered) => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const download = vi.fn();
  render(<ModelPicker onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} speakers={{ status, download }} />);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.queryByText(KEEP_RUNNING) !== null).toBe(status === "downloading");
  const button = screen.queryByRole("button", { name: "Download speaker labels" });
  expect(button !== null).toBe(offered);
  if (button) {
    await userEvent.click(button);
    expect(download).toHaveBeenCalledOnce();
    expect(document.activeElement?.textContent).toContain("Speaker labels");
  }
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

it("words a speech download like the other rows, with the percent rounded down", async () => {
  const running = downloading();
  const operation = { ...running.operation, downloaded_bytes: 1_512 };   // 37.8 %
  vi.spyOn(api, "getModels").mockResolvedValue({ ...running, operation });
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(operation);
  renderPicker();
  expect(await screen.findByText(/^Downloading… 37%$/)).toBeTruthy();
  // The row says one thing at a time: no "Not downloaded" next to the progress.
  expect(screen.queryByText("Not downloaded · 2.5 GB")).toBeNull();
});

it("cancels a download that an earlier visit started", async () => {
  const running = downloading();
  vi.spyOn(api, "getModels").mockResolvedValueOnce(running)
    .mockResolvedValue({ ...running, operation: { ...running.operation, status: "idle", phase: "cancelled" } });
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue(running.operation);
  const user = userEvent.setup();
  renderPicker();
  await user.click(await screen.findByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("earlier");
  expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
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
  expect(within(row).getByText("Local AI isn’t running right now.")).toBeTruthy();
  expect(row.querySelector(".pill--warn")?.textContent).toBe("Not running");
  await user.click(within(row).getByRole("button", { name: "Test again" }));
  expect(load).toHaveBeenCalledTimes(2);
  load.mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable", model_status: "installed" } }));
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
  expect(screen.queryByText("Not running")).toBeNull();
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
  expect(await screen.findByText("Ready on this Mac · answered in 0.8 s")).toBeTruthy();
  vi.mocked(api.testLocalModel).mockResolvedValue({ ok: false, model: "qwen3.5:4b", elapsed_ms: 15_000, message: "The model did not answer." });
  await user.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByText("The model did not answer.")).toBeTruthy();
});

/** The Local AI model in use is not on this Mac. */
function missing(): ModelsOverview {
  const data = overview({}, { local_ai: { ready: false, runtime: "reachable", model_status: "missing" } });
  data.roles[2].options[0] = { ...data.roles[2].options[0], size_label: "9.5 GB" };
  return data;
}
const localInstall = (patch: Partial<LocalModelInstall> = {}): LocalModelInstall => ({
  state: "idle", model: null, completed: 0, total: 0, message: "", ...patch,
});
const running = localInstall({ state: "downloading", model: "qwen3.5:4b", completed: 37, total: 100 });
const localRow = async () => (await screen.findByRole("combobox", { name: "Local AI model" })).closest(".list-row") as HTMLElement;

const SMALL_MAC = "The lightest model we tested. It may run slowly on this Mac’s 8 GB of memory; close other apps while using it.";
const recommendedOption = () => within(screen.getByRole("combobox", { name: "Local AI model" })).getAllByRole("option")[0].textContent;

it("says why the model is recommended for this Mac", async () => {
  const data = overview();
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  renderPicker();
  const line = within(await localRow()).getByText(data.roles[2].recommended.reason);
  expect(line.classList.contains("is-warn")).toBe(false);
  expect(recommendedOption()).toBe("Recommended — Qwen 3.5 4B (Ollama)");
});

it("does not call the model recommended on a Mac with little memory", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: {
    recommended: { model: "qwen3.5:4b", reason: SMALL_MAC, low_memory: true },
  } }));
  renderPicker();
  expect(within(await localRow()).getByText(SMALL_MAC).classList.contains("is-warn")).toBe(true);
  expect(recommendedOption()).toBe("Qwen 3.5 4B (Ollama)");
});

it.each([
  ["tight", "May run slowly; close other apps while using it."],
  ["too_large", "Too large for this Mac’s memory."],
  ["fits", null],
] as const)("warns when the chosen model is heavy for this Mac: %s", async (fit, warning) => {
  const data = overview();
  const [first] = data.roles[2].options;
  data.roles[2] = { ...data.roles[2], options: [first, { ...first, id: "gemma4:12b", label: "Gemma 4 12B", fit }],
    selected: { model: "gemma4:12b", family: "ollama", custom: false }, effective: { model: "gemma4:12b", family: "ollama" } };
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  renderPicker();
  const row = await localRow();
  expect(within(row).queryByText(data.roles[2].recommended.reason)).toBeNull();
  if (warning) expect(within(row).getByText(warning).classList.contains("is-warn")).toBe(true);
  else expect(row.textContent).not.toMatch(/this Mac’s memory|run (well|slowly)/);
});

it.each([
  ["too_large", true, "Too large for this Mac’s memory."],
  ["tight", false, ""],
] as const)("greys out Download when the chosen model is too large for this Mac: %s", async (fit, disabled, title) => {
  const data = missing();
  data.roles[2].options[0] = { ...data.roles[2].options[0], fit };
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
  const start = vi.spyOn(api, "installLocalModel").mockResolvedValue(running);
  const user = userEvent.setup();
  renderPicker();
  const button = within(await localRow()).getByRole("button", { name: "Download" }) as HTMLButtonElement;
  expect(button.disabled).toBe(disabled);
  expect(button.title).toBe(title);
  if (disabled) {
    await user.click(button);
    expect(start).not.toHaveBeenCalled();
  }
});

it("offers to download a Local AI model that is not on this Mac, with its size", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
  const start = vi.spyOn(api, "installLocalModel").mockResolvedValue(running);
  const user = userEvent.setup();
  renderPicker();
  const row = await localRow();
  expect(within(row).getByText("Not downloaded · 9.5 GB")).toBeTruthy();
  expect(row.textContent).not.toMatch(/ollama pull|Terminal/);
  await user.click(within(row).getByRole("button", { name: "Download" }));
  expect(start).toHaveBeenCalledExactlyOnceWith("qwen3.5:4b");
});

it("shows a running Local AI download and can cancel it", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(running);
  const cancel = vi.spyOn(api, "cancelLocalInstall").mockResolvedValue({ ...running, state: "cancelled" });
  const user = userEvent.setup();
  renderPicker();
  const row = await localRow();
  expect(await within(row).findByText("Downloading… 37% of 0.1 GB")).toBeTruthy();
  expect((within(row).getByRole("combobox") as HTMLSelectElement).disabled).toBe(true);
  await user.click(within(row).getByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledOnce();
  expect(await within(row).findByRole("button", { name: "Download" })).toBeTruthy();
});

it("names another model that is downloading, even when the selected one is ready", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable" } }));
  vi.spyOn(api, "getLocalInstall").mockResolvedValue({ ...running, model: "smollm:135m", completed: 40 });
  renderPicker();
  expect(await screen.findByText("smollm:135m · Downloading… 40% of 0.1 GB")).toBeTruthy();
  expect(screen.queryByText("Ready on this Mac")).toBeNull();
});

it("shows the running download when the start is refused because one already runs", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValueOnce(localInstall()).mockResolvedValue(running);
  vi.spyOn(api, "installLocalModel").mockRejectedValue(new Error("Another download is running."));
  const user = userEvent.setup();
  renderPicker();
  await user.click(within(await localRow()).getByRole("button", { name: "Download" }));
  expect(await screen.findByText("Downloading… 37% of 0.1 GB")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("reloads the models and refreshes the capabilities once the Local AI download is ready", async () => {
  const load = vi.spyOn(api, "getModels").mockResolvedValueOnce(missing())
    .mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable" } }));
  vi.spyOn(api, "getLocalInstall").mockResolvedValueOnce(running).mockResolvedValue({ ...running, state: "ready" });
  const refresh = vi.fn().mockResolvedValue(undefined);
  render(<ModelPicker onRetryCapabilities={refresh} />);
  expect(await screen.findByText("Ready on this Mac", undefined, { timeout: 3000 })).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledOnce();
});

it("says Retry download after a failed attempt and why it failed", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(
    localInstall({ state: "failed", model: "qwen3.5:4b", message: "The download stopped." }));
  renderPicker();
  expect(await screen.findByRole("button", { name: "Retry download" })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("The download stopped.");
});

it("says why a download of another model failed", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValueOnce({ ...running, model: "smollm:135m" }).mockResolvedValue(
    localInstall({ state: "failed", model: "smollm:135m", message: "The download stopped. Check your internet connection, then try again." }));
  renderPicker();
  expect((await screen.findByRole("alert", undefined, { timeout: 3000 })).textContent)
    .toBe("smollm:135m: The download stopped. Check your internet connection, then try again.");
  expect(within(await localRow()).getByRole("button", { name: "Download" })).toBeTruthy();
});

it("shows the size from Ollama's site, and asks only for a missing model", async () => {
  const check = vi.mocked(api.checkLocalModel).mockResolvedValue({ size_bytes: 9_461_576_343 } as LocalModelCheck);
  const data = missing();
  data.roles[2].options[0] = { ...data.roles[2].options[0], size_label: "6 GB" };
  const load = vi.spyOn(api, "getModels").mockResolvedValue(data);
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
  renderPicker();
  expect(await screen.findByText("Not downloaded · 9.5 GB")).toBeTruthy();
  expect(check).toHaveBeenCalledExactlyOnceWith("qwen3.5:4b");
  cleanup();
  check.mockClear();
  load.mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable" } }));
  renderPicker();
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
  expect(check).not.toHaveBeenCalled();
});

it("says not to quit during a download, then cancels to a fresh Download", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(missing());
  vi.spyOn(api, "getLocalInstall").mockResolvedValueOnce({ ...running, completed: 3_515_000_000, total: 9_500_000_000 })
    .mockResolvedValue({ ...running, state: "cancelled" });
  vi.spyOn(api, "cancelLocalInstall").mockResolvedValue({ ...running, state: "cancelling" });
  const user = userEvent.setup();
  renderPicker();
  const row = await localRow();
  expect(await within(row).findByText("Downloading… 37% of 9.5 GB")).toBeTruthy();
  expect(within(row).getByText(KEEP_RUNNING)).toBeTruthy();
  await user.click(within(row).getByRole("button", { name: "Cancel download" }));
  expect(within(row).getByText("Cancelling…")).toBeTruthy();
  expect(within(row).queryByText(KEEP_RUNNING)).toBeNull();   // nothing is downloading any more
  expect(within(row).queryByRole("button", { name: "Cancel download" })).toBeNull();
  expect(await within(row).findByRole("button", { name: "Download" }, { timeout: 3000 })).toBeTruthy();
  expect(within(row).queryByText(KEEP_RUNNING)).toBeNull();
});

it.each([["minimal", true], ["polished", true], ["off", false]] as const)("warns that %s cleanup needs the model: %s", async (cleanup_mode, shown) => {
  const data = missing();
  data.roles[2] = { ...data.roles[2], cleanup_mode };
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
  renderPicker();
  await localRow();
  expect(screen.queryByText(/^Cleanup needs the local AI model/) !== null).toBe(shown);
});

it("does not warn about cleanup once the model is ready", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { local_ai: { ready: true, runtime: "reachable", cleanup_mode: "minimal" } }));
  renderPicker();
  await localRow();
  expect(screen.queryByText(/^Cleanup needs/)).toBeNull();
});

it("says not to quit while the speech model downloads", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(downloading());
  renderPicker();
  expect(await screen.findByText(KEEP_RUNNING)).toBeTruthy();
});
