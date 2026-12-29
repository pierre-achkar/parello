import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { EntryList, type Entry, type EntryCopy } from "./EntryList";
import { Toasts } from "./ui/Toast";

afterEach(() => {
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  cleanup();
});

const copy: EntryCopy = {
  title: "Vocabulary", lede: "", addButton: "", keyLabel: "Term", valueLabel: "Change to",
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
const changeTo = () => screen.getByRole("textbox", { name: "Change to" });
async function add(user: ReturnType<typeof userEvent.setup>, word: string) {
  await user.click(screen.getByRole("button", { name: "Add term" }));
  await user.type(term(), word);
  await user.type(changeTo(), "fix{Enter}");
}

it("adds with Enter, closes the row and says so", async () => {
  const { user, onAdd, onChanged } = setup("term");
  await add(user, "Achkar");
  expect(onAdd).toHaveBeenCalledWith("Achkar", "fix");
  expect(onChanged).toHaveBeenCalledOnce();
  expect(screen.queryByRole("textbox", { name: "Term" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Added “Achkar”");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add term" }));
});

it("refuses a duplicate whatever the capitals", async () => {
  const { user, onAdd } = setup("term");
  await add(user, "HELIOS");
  expect(screen.getByText("“HELIOS” is already in your vocabulary.")).toBeTruthy();
  expect(term().getAttribute("aria-invalid")).toBe("true");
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
  await user.type(changeTo(), "fix");
  fireEvent.keyDown(term(), { key: "Enter", isComposing: true });
  expect(onAdd).not.toHaveBeenCalled();
});

it("does not save a term without its second field", async () => {
  const { user, onAdd } = setup("term");
  await user.click(screen.getByRole("button", { name: "Add term" }));
  await user.type(term(), "Achkar{Enter}");
  expect(onAdd).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Add" })).toHaveProperty("disabled", true);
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

it("takes the search away with the last entry, and undo brings both back", async () => {
  const { user } = setup("term");
  await user.click(screen.getByRole("button", { name: "Delete k8s" }));
  await user.type(screen.getByRole("searchbox"), "helios");
  await user.click(screen.getByRole("button", { name: "Delete Helios" }));
  expect(screen.getByText("Nothing here yet.")).toBeTruthy();   // not "Nothing matches", with no search to clear
  expect(screen.queryByRole("searchbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Undo" }));
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("helios");
  expect(screen.getByText("Helios")).toBeTruthy();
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
  expect(onAdd).toHaveBeenCalledWith("Helios", "fix");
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

function Renaming() {
  const [entries, setEntries] = useState<Entry[]>([{ id: "renamed", key: "Helos", value: "Sun" }]);
  return <EntryList kind="term" entries={entries} copy={{ ...copy, addButton: "Add term" }}
                    onAdd={async () => null} onDelete={async () => null} onChanged={() => {}}
                    onUpdate={async (id, key, value) => setEntries([{ id, key, value }])} />;
}

it("leaves the keyboard in the search when a rename hides the row", async () => {
  const user = userEvent.setup();
  render(<Renaming />);
  const search = screen.getByRole("searchbox");
  await user.type(search, "Helos");
  await user.click(screen.getByRole("button", { name: "Edit Helos" }));
  await user.clear(term());
  await user.type(term(), "Helios{Enter}");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add term" }));
  await user.clear(search);
  await user.type(search, "Hel");
  expect(screen.getByRole("button", { name: "Edit Helios" })).toBeTruthy();
  expect(document.activeElement).toBe(search);
});

const button = (name: string) => screen.getByRole("button", { name });

it("moves the keyboard to the next row after a delete, then to the add button", async () => {
  const { user } = setup("term");
  await user.click(button("Delete Helios"));
  expect(document.activeElement).toBe(button("Delete k8s"));
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(button("Add term"));
});

it("moves the keyboard to the previous row when the last one is deleted", async () => {
  const { user } = setup("term");
  await user.click(button("Delete k8s"));
  expect(document.activeElement).toBe(button("Delete Helios"));
});

it("keeps the text typed in one row when another is deleted", async () => {
  const { user } = setup("term");
  await user.click(button("Edit k8s"));
  await user.type(term(), "x");
  await user.click(button("Delete Helios"));
  expect(term()).toHaveProperty("value", "k8sx");
});

it("closes the row with Escape from its buttons, and Enter still presses them", async () => {
  const { user, onUpdate } = setup("term");
  for (const name of ["Cancel", "Save"]) {
    await user.click(button("Edit k8s"));
    button(name).focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Term" })).toBeNull();
  }
  await user.click(button("Edit k8s"));
  button("Cancel").focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("textbox", { name: "Term" })).toBeNull();
  expect(onUpdate).not.toHaveBeenCalled();
  await user.click(button("Edit k8s"));
  button("Save").focus();
  await user.keyboard("{Enter}");
  expect(onUpdate).toHaveBeenCalledOnce();
});

it("does not let a held Enter delete the next row", () => {
  setup("term");
  const button = screen.getByRole("button", { name: "Delete Helios" });
  expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
});
