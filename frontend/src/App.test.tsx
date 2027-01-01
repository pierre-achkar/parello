import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import App from "./App";
import { api } from "./api";
import { overview, row } from "./components/modelsFixture";
import { nativeBridge } from "./dictation/nativeBridge";
import { KEEP_RUNNING } from "./models/preparationState";

const model = "qwen3.5:4b";
const calls: string[] = [];
/** What the backend answers, by path. A test may change an answer while the app runs. */
let answers: Record<string, unknown> = {};

function openApp(view: string, setupVersion = 1, patch: Record<string, unknown> = {}) {
  calls.length = 0;
  window.history.replaceState(null, "", `/?view=${view}`);
  answers = {
    "/api/settings": { mode: "transcribe", language: "auto", timestamps: false, display_name: "" },
    "/api/dictation-preferences": { version: 1, setup_version: setupVersion, cleanup_enabled: true, history_enabled: true },
    "/api/jobs": { jobs: [] },
    "/api/live/recoveries": { sessions: [] },
    "/api/dictionary": { entries: [] },
    "/api/snippets": { snippets: [] },
    "/api/models": overview(),
    "/api/transforms": { selected_transform_id: "mine", transforms: [{ id: "mine", name: "Mine", prompt: "Be brief.", is_builtin: false }] },
    "/api/brief-templates": { templates: [{ id: "weekly", name: "Weekly", builtin: false, prompt: "## Wins" }] },
    "/api/models/local_ai/check": { model, installed: false, ollama: "running", can_download: true, message: "" },
    "/api/models/local_ai/install": { state: "idle", model: null, completed: 0, total: 0, message: "" },
    ...patch,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = input.split("?")[0];
    calls.push(path);
    return new Response(JSON.stringify(answers[path] ?? { detail: "Not here." }), { status: answers[path] === undefined ? 404 : 200 });
  }));
  render(<App />);
  return userEvent.setup();
}

const nav = (name: string) => within(document.querySelector<HTMLElement>(".sidebar")!).getByRole("button", { name });
const question = () => screen.queryByRole("dialog", { name: "Discard your changes?" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("opens Settings from the Mac menu", async () => {
  openApp("dictionary");
  await screen.findByRole("heading", { name: "Vocabulary" });
  await waitFor(() => expect(calls).toContain("/api/settings"));
  act(() => { window.dispatchEvent(new Event("parello:open-settings")); });
  expect(await screen.findByRole("dialog", { name: "Settings" })).toBeTruthy();
});

it("asks Ollama's library about the local AI only during setup", async () => {
  openApp("dictionary");
  await screen.findByRole("heading", { name: "Vocabulary" });
  await waitFor(() => expect(calls).toContain("/api/models/local_ai/install"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(calls).toContain("/api/models");
  expect(calls).not.toContain("/api/models/local_ai/check");
  cleanup();

  openApp("home", 0);
  await waitFor(() => expect(calls).toContain("/api/models/local_ai/check"));
});

it.each([
  ["templates", "Templates", "Template name", "Home"],
  ["transforms", "Rewrites", "Rewrite name", "Vocabulary"],
])("asks before the sidebar drops typed text in %s", async (view, title, label, target) => {
  const user = openApp(view);
  const name = await screen.findByRole("textbox", { name: label }) as HTMLInputElement;
  await user.type(name, " new");

  // Settings opens over the page and keeps the editor.
  await user.click(nav("Settings"));
  expect(question()).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Done" }));
  expect(name.value).toMatch(/ new$/);
  // So does the screen's own entry.
  await user.click(nav(title));
  expect(question()).toBeNull();

  // The Mac web view does not focus a clicked button, so nothing has the focus when the question opens.
  await user.click(name);
  name.blur();
  fireEvent.click(nav(target));
  await user.click(within(question()!).getByRole("button", { name: "Cancel" }));
  expect(question()).toBeNull();
  expect(name.isConnected && name.value).toMatch(/ new$/);
  expect(document.activeElement).toBe(name);

  // Also when the Flow Bar asks for the recording.
  act(() => { window.dispatchEvent(new CustomEvent("parello:meeting-command", { detail: { action: "show-live" } })); });
  expect(question()).toBeTruthy();
  await user.click(within(question()!).getByRole("button", { name: "Cancel" }));

  await user.click(nav(target));
  await user.click(within(question()!).getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("textbox", { name: label })).toBeNull();
  expect(nav(target).getAttribute("aria-current")).toBe("page");
  // Nothing is left behind that would ask again.
  await user.click(nav("Inserts"));
  expect(question()).toBeNull();
});

const install = (state: string, patch: object = {}) =>
  ({ state, model, completed: 0, total: 0, message: "", ...patch });
const downloading = install("downloading", { completed: 37, total: 100 });
const sidebar = () => within(document.querySelector<HTMLElement>(".sidebar")!);

/** Home, then a download started the way another screen starts one. */
async function downloadElsewhere() {
  const user = openApp("home");
  await screen.findByRole("heading", { name: /^Good / });
  await waitFor(() => expect(calls).toContain("/api/models/local_ai/install"));
  const answer = (next: object) => { answers["/api/models/local_ai/install"] = next; };
  answer(downloading);
  await act(async () => { await api.installLocalModel(model); });
  await sidebar().findByText("Downloading Local AI…");
  return { user, answer };
}

it("shows a model download started on another screen in the sidebar and on Home", async () => {
  const { user, answer } = await downloadElsewhere();
  expect(sidebar().getByText("37% · Don’t quit Parello")).toBeTruthy();
  expect(screen.getByText("Downloading Local AI… 37%")).toBeTruthy();
  expect(screen.getByText(KEEP_RUNNING)).toBeTruthy();
  expect(screen.getByRole("button", { name: "View download" })).toBeTruthy();

  await user.click(nav("Vocabulary"));
  await user.click(sidebar().getByRole("button", { name: /Downloading Local AI…/ }));
  const dialog = within(await screen.findByRole("dialog", { name: "Settings" }));
  expect(await dialog.findByLabelText("Dictation cleanup")).toBeTruthy();

  await user.click(dialog.getByRole("button", { name: "Done" }));
  answer(install("cancelled", { message: "Download cancelled." }));
  await waitFor(() => expect(sidebar().queryByText("Downloading Local AI…")).toBeNull(), { timeout: 3000 });
});

it("Home’s View download opens Settings › Models for a Local AI download", async () => {
  const { user } = await downloadElsewhere();
  await user.click(screen.getByRole("button", { name: "View download" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Settings" }));
  expect(await dialog.findByLabelText("Dictation cleanup")).toBeTruthy();
});

it("tells when a download started elsewhere is ready", async () => {
  const notify = vi.spyOn(nativeBridge, "notifyReady").mockImplementation(() => {});
  const { answer } = await downloadElsewhere();
  answer(install("ready", { model: "some-other:tag" }));
  await waitFor(() => expect(notify).toHaveBeenCalledWith("local-ai"), { timeout: 3000 });
  notify.mockRestore();
});

it("does not call a speech model that is ready a download while its files are still checked", async () => {
  const user = openApp("dictionary");
  await screen.findByRole("heading", { name: "Vocabulary" });
  const operation = { status: "downloading", backend: "parakeet", model: row("dictation").options[0].id, error: null,
    phase: "checking", request_id: "preparation-1" };
  const options = row("dictation").options.map((option, index) => (index === 0 ? { ...option, ready: true } : option));
  answers["/api/models"] = overview({ operation } as Parameters<typeof overview>[0], { dictation: { options, ready: true } });
  answers["/api/dictation-models/download"] = operation;
  const reads = calls.filter((path) => path === "/api/models").length;
  await user.click(nav("Home"));
  await screen.findByRole("heading", { name: /^Good / });
  await waitFor(() => expect(calls.filter((path) => path === "/api/models").length).toBeGreaterThan(reads));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(document.querySelector(".bg-status")).toBeNull();
});

const speechModel = (ready: boolean) =>
  overview({}, { dictation: { ready, options: row("dictation").options.map((option) => ({ ...option, ready })) } });

it.each([
  ["setup is done and the speech model is here", 1, { "/api/models": speechModel(true) }, true],
  ["setup is done and the speech model cannot be checked", 1, { "/api/models": undefined }, true],
  ["setup is done and the speech model is missing", 1, { "/api/models": speechModel(false) }, false],
  ["the onboarding is open, also with the speech model", 0, { "/api/models": speechModel(true) }, false],
])("tells the Mac app whether dictation can start: %s", async (_, setupVersion, patch, expected) => {
  const tell = vi.spyOn(nativeBridge, "dictationAvailable").mockResolvedValue({});
  openApp("home", setupVersion, patch);
  await waitFor(() => expect(calls).toContain("/api/models"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(tell.mock.calls.at(-1)).toEqual([expected]);
  expect(tell.mock.calls.filter(([available]) => available)).toHaveLength(expected ? 1 : 0);
  tell.mockRestore();
});

const needed = "Parello needs its speech model first";
const page = () => within(document.querySelector<HTMLElement>("main")!);
const speechOperation = (status: string, phase = status) => ({ status, phase, backend: "parakeet", model: row("dictation").options[0].id, error: null,
  request_id: "preparation-1", downloaded_bytes: 500, total_bytes: 1000 });
/** The speech model is not here, as Transcribe and Dictation hear it. */
const openWithoutSpeech = (operation: ReturnType<typeof speechOperation>) => openApp("transcribe", 1, {
  "/api/capabilities": { asr_backend: "parakeet", asr_cached: false, languages: [], audio_extensions: [], live: { available: true, cached: false, error: null } },
  "/api/dictation-capabilities": { stt: { status: "unavailable", backend: "parakeet" }, cleanup: { status: "ready" } },
  "/api/models": overview({ operation } as Parameters<typeof overview>[0]),
  "/api/dictation-models/download": operation,
});

it("shows the running download on Transcribe and Dictation instead of a warning", async () => {
  const user = openWithoutSpeech(speechOperation("downloading"));
  const line = await page().findByText("Downloading the speech model… 50%");
  expect(page().getByText("You can record as soon as it is ready.")).toBeTruthy();
  expect(line.closest("[role=status]")).toBeNull();   // a screen reader would read out every percent
  expect(page().queryByText(needed)).toBeNull();

  await user.click(nav("Dictation"));
  expect(page().getByText("Downloading the speech model… 50%")).toBeTruthy();
  expect(page().getByText("You can dictate as soon as it is ready.")).toBeTruthy();
  expect(page().queryByText(needed)).toBeNull();

  // The model has arrived, but the page has not heard of it yet: still no warning.
  answers["/api/models"] = { ...speechModel(true), operation: speechOperation("ready") };
  answers["/api/dictation-models/download"] = speechOperation("ready");
  await waitFor(() => expect(page().getByText("Downloading the speech model…")).toBeTruthy(), { timeout: 3000 });
  expect(page().queryByText(needed)).toBeNull();

  await user.click(page().getByRole("button", { name: "View download" }));
  expect(await screen.findByRole("heading", { name: "Finish speech setup" })).toBeTruthy();
});

it.each([
  ["nothing downloads", speechOperation("idle")],
  ["the download is being cancelled", speechOperation("downloading", "cancelling")],
  ["the download has failed", speechOperation("failed")],
])("asks for the speech model on Transcribe and Dictation when %s", async (_, operation) => {
  const user = openWithoutSpeech(operation);
  await waitFor(() => expect(calls).toContain("/api/models"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(page().getByText(needed)).toBeTruthy();
  await user.click(nav("Dictation"));
  expect(page().getByText(needed)).toBeTruthy();
  expect(page().getByRole("button", { name: "Finish speech setup" })).toBeTruthy();
});

/** Home with speech ready and no speaker labels. */
function openWithoutSpeakers(settings: object = {}) {
  return openApp("home", 1, {
    "/api/models": { ...overview({}, { dictation: { ready: true,
      options: row("dictation").options.map((option) => ({ ...option, ready: true })) } }), speaker_pack: { status: "missing" } },
    "/api/settings": { mode: "transcribe", language: "auto", timestamps: false, display_name: "", ...settings },
  });
}

it("offers speaker labels on Home until Not now is saved", async () => {
  const user = openWithoutSpeakers();
  await screen.findByText("Speaker labels show who said what in a meeting. Optional, 33 MB.");
  answers["/api/settings"] = { ...answers["/api/settings"] as object, speaker_labels_hint: false };
  await user.click(screen.getByRole("button", { name: "Not now" }));
  await waitFor(() => expect(screen.queryByText("Speaker labels show who said what in a meeting. Optional, 33 MB.")).toBeNull());
  expect(fetch).toHaveBeenCalledWith("/api/settings?partial=true", expect.objectContaining({ body: JSON.stringify({ speaker_labels_hint: false }) }));
});

it("never offers speaker labels after Not now", async () => {
  openWithoutSpeakers({ speaker_labels_hint: false });
  await waitFor(() => expect(calls).toContain("/api/models"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.queryByText("Speaker labels show who said what in a meeting. Optional, 33 MB.")).toBeNull();
});

it("keeps the offer and says why when Not now cannot be saved", async () => {
  const user = openWithoutSpeakers();
  await screen.findByText("Speaker labels show who said what in a meeting. Optional, 33 MB.");
  delete answers["/api/settings"];
  await user.click(screen.getByRole("button", { name: "Not now" }));
  await waitFor(() => expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain("Not here."));
  expect(screen.getByText("Speaker labels show who said what in a meeting. Optional, 33 MB.")).toBeTruthy();
});

it("downloads speaker labels from the Home row itself", async () => {
  const user = openWithoutSpeakers();
  answers["/api/models/speakers/download"] = { status: "downloading" };
  await user.click(await screen.findByRole("button", { name: "Download speaker labels" }));
  expect(calls).toContain("/api/models/speakers/download");
  expect(await screen.findByRole("button", { name: "View download" })).toBeTruthy();
});
