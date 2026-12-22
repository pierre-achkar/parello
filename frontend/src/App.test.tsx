import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import App from "./App";
import { overview } from "./components/modelsFixture";

const model = "qwen3.5:4b";
const calls: string[] = [];

function openApp(view: string, setupVersion = 1) {
  calls.length = 0;
  window.history.replaceState(null, "", `/?view=${view}`);
  const answers: Record<string, unknown> = {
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
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = input.split("?")[0];
    calls.push(path);
    return new Response(JSON.stringify(answers[path] ?? { detail: "Not here." }), { status: path in answers ? 200 : 404 });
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
