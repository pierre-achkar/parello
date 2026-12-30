import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { Toasts } from "../components/ui/Toast";
import type { BriefTemplate } from "../types";
import { Templates } from "./Templates";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const builtin = (id: string, name: string, prompt: string): BriefTemplate =>
  ({ id, name, builtin: true, edited: false, prompt, default_name: name, default_prompt: prompt });
const standUp = builtin("stand-up", "Stand-up", "## Done\nOne per person.\n\n## Blockers\nWhat blocks.");
const weekly: BriefTemplate = { id: "weekly", name: "Weekly", builtin: false, prompt: "## Wins\nGood news.\n\n## Risks\nBad news." };
const plain: BriefTemplate = { id: "plain", name: "Plain", builtin: false, prompt: "Write three sentences." };

function setup(templates: BriefTemplate[] = [standUp, weekly, plain], props = {}) {
  vi.spyOn(api, "listBriefTemplates").mockResolvedValue({ templates });
  const user = userEvent.setup();
  render(<><Templates {...props} /><Toasts /></>);
  return user;
}

type User = ReturnType<typeof userEvent.setup>;
const open = async (user: User, name: RegExp) => user.click(await screen.findByRole("button", { name }));
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (user: User, name: string | RegExp) => user.click(button(name));
const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
const titles = () => screen.getAllByRole("textbox", { name: "Section title" }) as HTMLInputElement[];
const saver = () =>
  vi.spyOn(api, "updateBriefTemplate").mockImplementation(async (id, name, prompt) => ({ ...weekly, id, name, prompt }));
const adder = () => vi.spyOn(api, "addBriefTemplate").mockImplementation(async (name, prompt) => ({ id: "new", name, prompt, builtin: false }));

it("groups templates, summarises their sections and opens a built-in read-only", async () => {
  setup();
  const mine = await screen.findByRole("group", { name: "Your templates" });
  expect(within(mine).getByRole("button", { name: /^Weekly/ }).textContent).toBe("WeeklyWins · Risks");
  expect(within(mine).getByRole("button", { name: /^Plain/ }).textContent).toBe("PlainNo sections yet");
  expect(button(/^Stand-up/).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Built in · 2 sections")).toBeTruthy();
  expect(screen.getByText("None. Parello writes each section from the transcript.")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "‹ Back to Brief" })).toBeNull();
});

it("says so when there are no own templates", async () => {
  setup([standUp]);
  expect(await screen.findByText("None yet. Duplicate a built-in one or start a new template.")).toBeTruthy();
});

it("keeps hidden section instructions when a built-in is duplicated", async () => {
  const user = setup();
  const add = adder();
  const changed = vi.fn();
  window.addEventListener("brief-templates-changed", changed);
  await open(user, /^Stand-up/);
  await press(user, "Duplicate and edit");
  expect(add).toHaveBeenCalledWith("Stand-up (my version)", standUp.prompt);
  expect(changed).toHaveBeenCalled();
  expect(await screen.findByText("Copied to your templates")).toBeTruthy();
  expect(document.activeElement).toBe(field("Template name"));
  window.removeEventListener("brief-templates-changed", changed);
});

it("lists a built-in the user edited under Your templates, and deleting it restores the original", async () => {
  const user = setup([{ ...standUp, name: "Daily", edited: true }]);
  const update = saver().mockResolvedValue(standUp);
  const remove = vi.spyOn(api, "deleteBriefTemplate");
  const mine = await screen.findByRole("group", { name: "Your templates" });
  await user.click(within(mine).getByRole("button", { name: /^Daily/ }));
  await press(user, "Delete template");
  expect(screen.getByRole("dialog").textContent).toContain("“Daily” will go back to the original “Stand-up”.");
  expect(screen.getByRole("dialog").textContent).toContain("Briefs you already made with it stay as they are.");
  await press(user, "Delete");
  expect(update).toHaveBeenCalledWith("stand-up", "Stand-up", standUp.default_prompt);
  expect(remove).not.toHaveBeenCalled();
  expect(await screen.findByText("Template restored")).toBeTruthy();
  expect(screen.queryByText("Template deleted")).toBeNull();
  expect(document.activeElement).toBe(button(/^Stand-up/));
});

it("deletes a custom template only after confirming, and cannot be dismissed while deleting", async () => {
  const user = setup();
  let finish: (v: { ok: boolean }) => void = () => {};
  const remove = vi.spyOn(api, "deleteBriefTemplate").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  await open(user, /^Weekly/);
  await press(user, "Delete template");
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog").textContent).toContain("“Weekly” will be removed.");
  expect(screen.getByText("Briefs you already made with it stay as they are.")).toBeTruthy();
  await press(user, "Delete");
  await press(user, "Cancel");
  expect(screen.getByRole("dialog")).toBeTruthy();
  finish({ ok: true });
  expect(await screen.findByText("Template deleted")).toBeTruthy();
  expect(remove).toHaveBeenCalledWith("weekly");
  expect(screen.queryByRole("button", { name: /^Weekly/ })).toBeNull();
  expect(document.activeElement).toBe(button(/^Stand-up/));
});

it("moves a section together with its instruction, keeping focus on the moved row", async () => {
  const user = setup();
  const update = saver();
  await open(user, /^Weekly/);
  expect((screen.getAllByRole("button", { name: "Move up" })[0] as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getAllByRole("button", { name: "Move down" })[1] as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getAllByRole("button", { name: /Move down/ })[0]);
  // "Wins" is now last, so its "Move down" is off and "Move up" takes over.
  expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "Move up" })[1]);
  await press(user, "Save");
  expect(update).toHaveBeenCalledWith("weekly", "Weekly", "## Risks\nBad news.\n\n## Wins\nGood news.");
  expect(await screen.findByText("Template saved")).toBeTruthy();
  expect(document.activeElement).toBe(button(/^Weekly/));
});

it("does not let a # line in the extra instructions become a section", async () => {
  const user = setup();
  const update = saver();
  await open(user, /^Weekly/);
  await user.type(field("Extra instructions optional"), "# # Be brief{Enter}  ## #Now");
  await press(user, "Save");
  expect(update).toHaveBeenCalledWith("weekly", "Weekly", expect.stringMatching(/^Be brief\nNow\n\n## Wins/));
});

it.each([
  "Write three sentences.\n#hashtag stays",
  "Intro text.\n\n# One\na\n\n### Two\nb\nc",
])("loses nothing from a stored prompt %j and keeps Save off until something changes", async (prompt) => {
  const user = setup([standUp, { ...plain, prompt }]);
  const update = saver();
  await open(user, /^Plain/);
  expect(button("Save").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  await user.type(field("Template name"), "!");
  await press(user, "Save");
  expect(update.mock.calls[0][2]).toBe(prompt.replace(/^#{1,6} /gm, "## "));
});

it.each([["Same", "Same"], ["Straße", " STRASSE "]])("opens a template titled %j and %j, but blocks Save and says why", async (one, two) => {
  const user = setup([standUp, { ...weekly, prompt: `## ${one}\nfirst\n\n## ${two.trim()}\nsecond` }]);
  const update = saver();
  await open(user, /^Weekly/);
  expect(titles().map((t) => t.value)).toEqual([one, two.trim()]);
  await user.type(field("Template name"), "!");
  expect(button("Save").disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("Sections 1 and 2 have the same title");
  await user.type(titles()[1], " too");
  expect(screen.queryByRole("alert")).toBeNull();
  await press(user, "Save");
  expect(update).toHaveBeenCalledWith("weekly", "Weekly!", `## ${one}\nfirst\n\n## ${two.trim()} too\nsecond`);
});

it("keeps titles containing #", async () => {
  const user = setup();
  const update = saver();
  await open(user, /^Weekly/);
  await press(user, "Add section");
  expect(document.activeElement).toBe(titles()[2]);
  await user.type(titles()[2], "# of C#");
  await press(user, "Save");
  expect(update).toHaveBeenCalledWith("weekly", "Weekly", `${weekly.prompt}\n\n## # of C#`);
});

it("never drops a hidden instruction silently when its title is emptied", async () => {
  const user = setup();
  await open(user, /^Weekly/);
  await user.clear(titles()[1]);
  expect(button("Save").disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("Section 2 needs a title");
});

it("moves focus sensibly when sections are removed and stops adding at 12", async () => {
  const user = setup();
  await open(user, /^Weekly/);
  await user.click(screen.getAllByRole("button", { name: "Remove section" })[0]);
  expect(document.activeElement).toBe(titles()[0]);
  expect(titles()[0].value).toBe("Risks");
  await press(user, "Remove section");
  expect(document.activeElement).toBe(button("Add section"));
  expect(button("Save").disabled).toBe(true);
  for (let i = 0; i < 12; i += 1) await press(user, "Add section");
  expect(button("Add section").disabled).toBe(true);
});

it("starts a new template from three sections and saves it only with a name", async () => {
  const user = setup();
  const add = adder();
  await screen.findByRole("group", { name: "Your templates" });
  await press(user, "New template");
  expect(document.activeElement).toBe(field("Template name"));
  expect(titles().map((t) => t.value)).toEqual(["Summary", "Decisions", "Action items"]);
  expect(button("Save").disabled).toBe(true);
  await user.type(field("Template name"), "Sync");
  await press(user, "Save");
  expect(add).toHaveBeenCalledWith("Sync", "## Summary\n\n## Decisions\n\n## Action items");
});

it("keeps typed text and shows the reason when saving fails", async () => {
  const user = setup();
  vi.spyOn(api, "updateBriefTemplate").mockRejectedValue(new Error("The prompt must be 1-4000 characters."));
  await open(user, /^Weekly/);
  await user.type(field("Extra instructions optional"), "Long");
  await press(user, "Save");
  expect((await screen.findByRole("alert")).textContent).toBe("The prompt must be 1-4000 characters.");
  expect(field("Extra instructions optional").value).toBe("Long");
  expect(document.activeElement).toBe(button("Save"));
});

it("asks before switching rows or starting a new template loses typed text", async () => {
  const user = setup(undefined, { fromMeeting: true, onBack: vi.fn() });
  await open(user, /^Weekly/);
  await user.type(field("Template name"), "!");
  for (const leave of [/^Stand-up/, "New template", "‹ Back to Brief"]) {
    await press(user, leave);
    expect(screen.getByRole("dialog").textContent).toContain("Discard your changes?");
    await press(user, "Cancel");
    expect(field("Template name").value).toBe("Weekly!");
  }
  await press(user, /^Stand-up/);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard" }));
  expect(screen.getByRole("heading", { name: "Stand-up" })).toBeTruthy();
});

it("discards edits back to the stored template", async () => {
  const user = setup();
  await open(user, /^Weekly/);
  await user.type(field("Template name"), "!");
  await press(user, "Discard");
  expect(field("Template name").value).toBe("Weekly");
  expect(document.activeElement).toBe(field("Template name"));
});

it("saves and uses a template from a meeting", async () => {
  const onUse = vi.fn();
  const onBack = vi.fn();
  const user = setup(undefined, { fromMeeting: true, onUse, onBack });
  adder();
  await screen.findByRole("group", { name: "Your templates" });
  await press(user, "‹ Back to Brief");
  expect(onBack).toHaveBeenCalled();
  await press(user, "New template");
  await user.type(field("Template name"), "Retro");
  await press(user, "Save and use");
  expect(onUse).toHaveBeenCalledWith("new");
});

it("shows why the list failed, offers a retry, and still creates templates", async () => {
  const list = vi.spyOn(api, "listBriefTemplates").mockRejectedValue(new Error("Templates are unavailable."));
  const user = userEvent.setup();
  render(<Templates />);
  expect((await screen.findByRole("alert")).textContent).toContain("Templates are unavailable.");
  await press(user, "New template");
  await user.type(field("Template name"), "Mine");
  list.mockResolvedValue({ templates: [standUp] });
  await press(user, "Try again");
  expect(await screen.findByRole("button", { name: /^Stand-up/ })).toBeTruthy();
  expect(document.activeElement).toBe(button(/^Mine/));
  expect(field("Template name").value).toBe("Mine");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("takes the keyboard to Try again after a failed retry, and to the selected row after a good one", async () => {
  const list = vi.spyOn(api, "listBriefTemplates").mockRejectedValue(new Error("Templates are unavailable."));
  const user = userEvent.setup();
  render(<Templates />);
  await screen.findByRole("alert");
  expect(document.activeElement).toBe(document.body);
  await press(user, "Try again");
  await screen.findByRole("alert");
  expect(document.activeElement).toBe(button("Try again"));
  list.mockResolvedValue({ templates: [standUp] });
  await press(user, "Try again");
  await screen.findByRole("heading", { name: "Stand-up" });
  expect(document.activeElement).toBe(button(/^Stand-up/));
});

it("does not take the keyboard on the first load", async () => {
  setup();
  await screen.findByRole("group", { name: "Your templates" });
  expect(document.activeElement).toBe(document.body);
});

it("saves and uses an edited template from a meeting", async () => {
  const onUse = vi.fn();
  const user = setup(undefined, { fromMeeting: true, onUse });
  saver();
  await open(user, /^Weekly/);
  await user.type(field("Template name"), "!");
  await press(user, "Save and use");
  expect(onUse).toHaveBeenCalledWith("weekly");
});

it("uses a duplicate from a meeting only once it is changed and saved", async () => {
  const onUse = vi.fn();
  const user = setup(undefined, { fromMeeting: true, onUse });
  adder();
  saver();
  await open(user, /^Stand-up/);
  await press(user, "Duplicate and edit");
  expect(onUse).not.toHaveBeenCalled();
  await user.type(field("Template name"), "!");
  await press(user, "Save and use");
  expect(onUse).toHaveBeenCalledWith("new");
});
