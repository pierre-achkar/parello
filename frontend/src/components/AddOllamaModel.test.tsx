import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { KEEP_RUNNING } from "../models/preparationState";
import type { LocalModelCheck, LocalModelInstall } from "../types";
import { ModelPicker } from "./ModelPicker";
import { overview } from "./modelsFixture";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const report = (patch: Partial<LocalModelCheck> = {}): LocalModelCheck => ({
  model: "llama3:8b", installed: false, size_bytes: 3.4 * 2 ** 30, need_gb: 5.1, memory_gb: 16, free_disk_gb: 200,
  fit: "fits", disk: "ok", ollama: "running", can_download: true, message: "", ...patch,
});
const install = (patch: Partial<LocalModelInstall> = {}): LocalModelInstall => ({
  state: "downloading", model: "llama3:8b", completed: 0, total: 100, message: "", ...patch,
});

const picker = () => document.getElementById("model-local_ai") as HTMLSelectElement;

async function openDialog(user: ReturnType<typeof userEvent.setup>, data = overview()) {
  vi.spyOn(api, "getModels").mockResolvedValue(data);
  render(<ModelPicker onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} />);
  const select = await screen.findByRole("combobox", { name: "Local AI model" }) as HTMLSelectElement;
  await user.selectOptions(select, "Add model…");
  expect(await screen.findByRole("dialog", { name: "Add Ollama model" })).toBeTruthy();
  expect(picker().value).toBe("");
  return select;
}

async function check(user: ReturnType<typeof userEvent.setup>, result: LocalModelCheck) {
  vi.spyOn(api, "checkLocalModel").mockResolvedValue(result);
  await user.type(screen.getByLabelText("Ollama model ID"), "llama3:8b");
  await user.click(screen.getByRole("button", { name: "Check" }));
}

it("opens Add model… in a dialog and keeps the selection when it is cancelled", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(picker().value).toBe("");
  await user.selectOptions(picker(), "Add model…");
  expect(await screen.findByRole("dialog", { name: "Add Ollama model" })).toBeTruthy();
});

it.each([
  [{}, "Should run well on this Mac."],
  [{ fit: "tight" as const }, "May run slowly; close other apps while using it."],
  [{ fit: "too_large" as const, can_download: false }, "Too large for this Mac's memory."],
  [{ fit: "unknown" as const, size_bytes: null, need_gb: null }, "Fit can't be determined for this model."],
])("shows the fit verdict %#", async (patch, verdict) => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report(patch));
  expect(await screen.findByText(verdict)).toBeTruthy();
  const button = screen.getByRole("button", { name: "Download and use" }) as HTMLButtonElement;
  expect(button.disabled).toBe((patch as { can_download?: boolean }).can_download === false);
});

it("describes the download and memory estimate", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report());
  expect(await screen.findByText("About 3.7 GB download · needs about 5.1 GB of memory (estimate). This Mac has 16 GB of memory and 200 GB of free disk space.")).toBeTruthy();
});

it("names only what it knows about this Mac", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report({ free_disk_gb: null, disk: "unknown" }));
  expect(await screen.findByText("About 3.7 GB download · needs about 5.1 GB of memory (estimate). This Mac has 16 GB of memory.")).toBeTruthy();
});

it("says when Ollama is not running and blocks the download", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report({ ollama: "not_running", fit: "unknown", can_download: false, message: "Start Ollama, then check again." }));
  expect(await screen.findByText("Start Ollama, then check again.")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Download and use" }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows progress, then closes and selects the new model only once the backend says ready", async () => {
  const user = userEvent.setup();
  const data = overview();
  await openDialog(user, data);
  await check(user, report());
  const states = [install({ completed: 42 }), install({ state: "loading" }), install({ state: "ready" })];
  vi.spyOn(api, "installLocalModel").mockResolvedValue(install());
  vi.spyOn(api, "getLocalInstall").mockImplementation(async () => states.length > 1 ? states.shift()! : states[0]);
  await user.click(await screen.findByRole("button", { name: "Download and use" }));
  expect(await screen.findByText("Downloading… 0% of 0.1 GB")).toBeTruthy();
  expect(await screen.findByText("Downloading… 42% of 0.1 GB")).toBeTruthy();
  expect(await screen.findByText("Loading the model…")).toBeTruthy();
  expect(screen.queryByText(/Ready/)).toBeNull();
  vi.mocked(api.getModels).mockResolvedValue(overview({}, { local_ai: {
    selected: { model: "llama3:8b", family: "ollama", custom: true },
    options: [{ ...data.roles[2].options[0], id: "llama3:8b", label: "llama3:8b" }],
  } }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(picker().value).toBe("llama3:8b"));
});

it("keeps the old model and shows an alert when the install fails", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report());
  vi.spyOn(api, "installLocalModel").mockResolvedValue(install());
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(install({ state: "failed", message: "Ollama could not load this model." }));
  await user.click(await screen.findByRole("button", { name: "Download and use" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Ollama could not load this model.");
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(picker().value).toBe("");
});

/** A download started from the dialog; `current` is what the backend reports. */
async function startDownload(user: ReturnType<typeof userEvent.setup>) {
  let current = install({ state: "idle", model: null });
  vi.spyOn(api, "getLocalInstall").mockImplementation(async () => current);
  vi.spyOn(api, "installLocalModel").mockImplementation(async () => current = install());
  const cancel = vi.spyOn(api, "cancelLocalInstall").mockImplementation(async () => current = install({ state: "cancelled" }));
  await openDialog(user);
  await check(user, report());
  await user.click(await screen.findByRole("button", { name: "Download and use" }));
  await screen.findByText("Downloading… 0% of 0.1 GB");
  return cancel;
}

it.each(["Continue in the background", "Close add ollama model", "Escape"])("keeps downloading after %s and shows it in the Models row", async (how) => {
  const user = userEvent.setup();
  const cancel = await startDownload(user);
  if (how === "Escape") await user.keyboard("{Escape}");
  else await user.click(screen.getByRole("button", { name: how }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(cancel).not.toHaveBeenCalled();
  expect(await screen.findByText("llama3:8b · Downloading… 0% of 0.1 GB")).toBeTruthy();
});

it("stops the download with Cancel download and keeps the dialog open", async () => {
  const user = userEvent.setup();
  const cancel = await startDownload(user);
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledOnce();
  expect(await screen.findByRole("button", { name: "Download and use" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(screen.queryByText("Downloading… 0% of 0.1 GB")).toBeNull();
  expect(picker().value).toBe("");
});

it("says how much space is missing, and checks again once some is free", async () => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report({ disk: "insufficient", free_disk_gb: 1, can_download: false }));
  expect(await screen.findByText("Not enough space for llama3:8b")).toBeTruthy();
  expect(screen.getByText("It needs 3.7 GB, and 1 GB is free on this Mac.")).toBeTruthy();
  vi.mocked(api.checkLocalModel).mockClear().mockResolvedValue(report());
  // Read where Ollama keeps its models; the disk in the overview (312 GB) can be another one.
  const space = vi.spyOn(api, "getLocalFreeSpace").mockResolvedValue({ free_disk_gb: 1 });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(api.checkLocalModel).not.toHaveBeenCalled(); // that check goes online, so only when it can help
  space.mockResolvedValue({ free_disk_gb: 9 });
  act(() => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(screen.queryByText("Not enough space for llama3:8b")).toBeNull());
  expect((screen.getByRole("button", { name: "Download and use" }) as HTMLButtonElement).disabled).toBe(false);
});

it.each([
  [3.5, "It needs 3.7 GB, and 3.5 GB is free on this Mac."],
  [3.7, "It needs 3.7 GB plus 2 GB to spare, and 3.7 GB is free on this Mac."],
])("compares size and free space in the same unit (%s GB free)", async (free_disk_gb, text) => {
  const user = userEvent.setup();
  await openDialog(user);
  await check(user, report({ disk: "insufficient", free_disk_gb, can_download: false }));
  expect(await screen.findByText(text)).toBeTruthy();
});

it("says not to quit while downloading, and waits while cancelling", async () => {
  const user = userEvent.setup();
  const cancel = await startDownload(user);
  expect(screen.getAllByText(KEEP_RUNNING).length).toBeGreaterThan(0);
  cancel.mockResolvedValue(install({ state: "cancelling" }));
  await user.click(screen.getByRole("button", { name: "Cancel download" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Cancelling…")).toBeTruthy();
  expect(within(dialog).queryByText(KEEP_RUNNING)).toBeNull();   // nothing is downloading any more
  expect((within(dialog).getByRole("button", { name: "Cancel download" }) as HTMLButtonElement).disabled).toBe(true);
});
