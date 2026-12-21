import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { EntryList, type EntryCopy } from "./EntryList";
import { Toasts } from "./ui/Toast";

afterEach(() => {
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  cleanup();
});

const copy: EntryCopy = {
  title: "Vocabulary", lede: "", addButton: "", keyLabel: "Term", valueLabel: "Replace with (optional)",
  cardLabel: "Words", searchLabel: "Search", count: (n) => `${n} terms`, emptyText: "Nothing here yet.",
  duplicate: (key) => `“${key}” is already in your vocabulary.`, rowTitle: (key) => key, rowSub: (value) => value,
};

let run = 0; // deleted ids stay hidden for the whole session, so every test gets its own
function setup(kind: "term" | "insert") {
  run += 1;
  const spies = {
    onAdd: vi.fn().mockResolvedValue(null), onUpdate: vi.fn().mockResolvedValue(null),
    onDelete: vi.fn().mockResolvedValue(null), onChanged: vi.fn(),
  };
  const entries = [{ id: `h${run}`, key: "Helios", value: "" }, { id: `k${run}`, key: "k8s", value: "Kubernetes" }];
  const user = userEvent.setup();
  render(<>
    <EntryList kind={kind} entries={entries} {...spies}
               copy={{ ...copy, addButton: kind === "term" ? "Add term" : "Add insert" }} />
    <Toasts />
  </>);
  return { user, ids: entries.map((entry) => entry.id), ...spies };
}

const term = () => screen.getByRole("textbox", { name: "Term" });
async function add(user: ReturnType<typeof userEvent.setup>, word: string) {
  await user.click(screen.getByRole("button", { name: "Add term" }));
  await user.type(term(), `${word}{Enter}`);
}

it("adds with Enter, closes the row and says so", async () => {
  const { user, onAdd, onChanged } = setup("term");
  await add(user, "Achkar");
  expect(onAdd).toHaveBeenCalledWith("Achkar", "");
  expect(onChanged).toHaveBeenCalledOnce();
  expect(screen.queryByRole("textbox", { name: "Term" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Added “Achkar”");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add term" }));
});

it("refuses a duplicate whatever the capitals", async () => {
  const { user, onAdd } = setup("term");
  await add(user, "HELIOS");
  expect(screen.getByText("“HELIOS” is already in your vocabulary.")).toBeTruthy();
  expect(onAdd).not.toHaveBeenCalled();
});

it("keeps Shift+Enter as a new line in an insert", async () => {
  const { user, onAdd } = setup("insert");
  await user.click(screen.getByRole("button", { name: "Add insert" }));
  await user.type(screen.getAllByRole("textbox")[0], "sig");
  await user.type(screen.getAllByRole("textbox")[1], "Best,{Shift>}{Enter}{/Shift}Ada");
  expect(onAdd).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(onAdd).toHaveBeenCalledWith("sig", "Best,\nAda");
});

it("does not save while an accent or IME choice is being made", async () => {
  const { user, onAdd } = setup("term");
  await user.click(screen.getByRole("button", { name: "Add term" }));
  await user.type(term(), "Achkar");
  fireEvent.keyDown(term(), { key: "Enter", isComposing: true });
  expect(onAdd).not.toHaveBeenCalled();
});

it("keeps what was typed when saving fails", async () => {
  const { user, onAdd } = setup("term");
  onAdd.mockRejectedValue(new Error("Disk is full."));
  await add(user, "Achkar");
  expect(await screen.findByText("Disk is full.")).toBeTruthy();
  expect(term()).toHaveProperty("value", "Achkar");
});

it("edits in place, saves with Enter and cancels with Escape", async () => {
  const { user, onUpdate, ids } = setup("term");
  await user.click(screen.getByRole("button", { name: "Edit k8s" }));
  await user.type(term(), "x{Escape}");
  expect(onUpdate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit k8s" }));

  await user.click(screen.getByRole("button", { name: "Edit k8s" }));
  await user.clear(term());
  await user.type(term(), "helios");
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  await user.clear(term());
  await user.type(term(), "K8S{Enter}");
  expect(onUpdate).toHaveBeenCalledWith(ids[1], "K8S", "Kubernetes");
  expect(screen.getByRole("status").textContent).toBe("Saved");
});

it("searches plain text, not a pattern", async () => {
  const { user } = setup("term");
  await user.type(screen.getByRole("searchbox"), "(*");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.getByText("Nothing matches “(*”.")).toBeTruthy();
});

it("hides a deleted row but deletes it only after the undo time", async () => {
  const { user, onDelete } = setup("term");
  await user.click(screen.getByRole("button", { name: "Delete Helios" }));
  expect(screen.queryByText("Helios")).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
});

it("finishes deleting a word before adding it again", async () => {
  const { user, onAdd, onDelete } = setup("term");
  let finish = () => {};
  onDelete.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  await user.click(screen.getByRole("button", { name: "Delete Helios" }));
  await add(user, "Helios");
  expect(onDelete).toHaveBeenCalledOnce();
  expect(onAdd).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(onAdd).toHaveBeenCalledWith("Helios", "");
});

it("does not add when that delete fails, and brings the row back with the reason", async () => {
  const { user, onAdd, onDelete } = setup("term");
  onDelete.mockRejectedValue(new Error("Disk is full."));
  await user.click(screen.getByRole("button", { name: "Delete Helios" }));
  await add(user, "Helios");
  expect(onAdd).not.toHaveBeenCalled();
  expect(document.querySelector(".ok-toast")?.textContent).toBe("Disk is full.");
  expect(screen.getByRole("button", { name: "Delete Helios" })).toBeTruthy();
  expect(term()).toHaveProperty("value", "Helios");
});

it("finishes a delete before another row takes over its word", async () => {
  const { user, onUpdate, onDelete } = setup("term");
  let finish = () => {};
  onDelete.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  await user.click(screen.getByRole("button", { name: "Delete Helios" }));
  await user.click(screen.getByRole("button", { name: "Edit k8s" }));
  await user.clear(term());
  await user.type(term(), "Helios{Enter}");
  expect(onUpdate).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(onUpdate).toHaveBeenCalledOnce();
});
