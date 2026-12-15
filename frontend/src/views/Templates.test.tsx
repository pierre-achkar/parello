import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { BriefTemplate } from "../types";
import { Templates } from "./Templates";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const standUp: BriefTemplate = {
  id: "stand-up", name: "Stand-up", builtin: true, edited: false,
  prompt: "Write a brief.\n\n## Done\nx\n\n## Blockers\ny",
  default_name: "Stand-up", default_prompt: "Write a brief.\n\n## Done\nx\n\n## Blockers\ny",
};
const retro: BriefTemplate = { id: "r1", name: "Retro", builtin: false, prompt: "Just a plain prompt" };

function setup(templates: BriefTemplate[], props = {}) {
  vi.spyOn(api, "listBriefTemplates").mockResolvedValue({ templates });
  const user = userEvent.setup();
  render(<Templates {...props} />);
  return user;
}

it("lists custom and built-in templates with their headings", async () => {
  setup([standUp, retro]);
  expect(await screen.findByText("Done · Blockers")).toBeTruthy();
  expect(screen.getByText("Just a plain prompt")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Your templates" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Built in" })).toBeTruthy();
});

it("says so when there are no custom templates", async () => {
  setup([standUp]);
  expect(await screen.findByText("No custom templates yet.")).toBeTruthy();
});

it("creates a template from the starter prompt and notifies open Brief tabs", async () => {
  const user = setup([standUp]);
  const add = vi.spyOn(api, "addBriefTemplate").mockResolvedValue(retro);
  const changed = vi.fn();
  window.addEventListener("brief-templates-changed", changed);
  await user.click(await screen.findByRole("button", { name: "New template" }));
  expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value)
    .toContain("## Summary\nExplain what the meeting was about");
  await user.type(screen.getByLabelText("Template name"), "Project sync");
  await user.click(screen.getByRole("button", { name: "Save template" }));
  expect(add).toHaveBeenCalledWith("Project sync", expect.stringContaining("## Next steps"));
  expect(changed).toHaveBeenCalled();
  window.removeEventListener("brief-templates-changed", changed);
});

it("saves and uses a template created from a meeting", async () => {
  const onUse = vi.fn();
  const user = setup([standUp], { fromMeeting: true, onUse, onBack: vi.fn() });
  vi.spyOn(api, "addBriefTemplate").mockResolvedValue(retro);
  expect(await screen.findByRole("button", { name: "‹ Back to Brief" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New template" }));
  await user.type(screen.getByLabelText("Template name"), "Retro");
  await user.click(screen.getByRole("button", { name: "Save and use" }));
  expect(onUse).toHaveBeenCalledWith("r1");
});

it("edits a built-in and restores its default into the form without saving", async () => {
  const user = setup([{ ...standUp, name: "Daily", prompt: "## Only", edited: true }]);
  const update = vi.spyOn(api, "updateBriefTemplate").mockResolvedValue(standUp);
  await user.click(await screen.findByRole("button", { name: "Edit Daily" }));
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Restore default" }));
  expect((screen.getByLabelText("Template name") as HTMLInputElement).value).toBe("Stand-up");
  expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe(standUp.default_prompt);
  expect(update).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Save template" }));
  expect(update).toHaveBeenCalledWith("stand-up", "Stand-up", standUp.default_prompt);
});

it("removes a custom template only after confirming", async () => {
  const user = setup([standUp, retro]);
  const remove = vi.spyOn(api, "deleteBriefTemplate").mockResolvedValue({ ok: true });
  await user.click(await screen.findByRole("button", { name: "Edit Retro" }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(remove).not.toHaveBeenCalled();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText(/Briefs already generated with it will stay as they are/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Remove template" }));
  expect(remove).toHaveBeenCalledWith("r1");
});

it("shows save errors and rejects an empty name", async () => {
  const user = setup([standUp]);
  vi.spyOn(api, "addBriefTemplate").mockRejectedValue(new Error("Could not save this template."));
  await user.click(await screen.findByRole("button", { name: "New template" }));
  await user.click(screen.getByRole("button", { name: "Save template" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Enter a template name and a prompt.");
  await user.type(screen.getByLabelText("Template name"), "X");
  await user.click(screen.getByRole("button", { name: "Save template" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save this template.");
});
