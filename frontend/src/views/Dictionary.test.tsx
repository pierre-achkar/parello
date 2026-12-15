import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictionaryEntry } from "../types";
import { Dictionary } from "./Dictionary";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const entries: DictionaryEntry[] = [
  { id: "zeta", term: "Zeta", expansion: null, starred: false },
  { id: "alpha", term: "Alpha", expansion: "First", starred: true },
  { id: "street", term: "Straße", expansion: "Street", starred: false },
  { id: "cafe", term: "Café", expansion: null, starred: false },
];

function setup(items: DictionaryEntry[] = entries) {
  const onChanged = vi.fn();
  const user = userEvent.setup();
  render(<Dictionary entries={items} onChanged={onChanged} />);
  return { onChanged, user };
}

it("shows pinned entries first and sorts by term", () => {
  setup();

  const rows = screen.getAllByRole("listitem").map((row) => row.textContent);
  expect(rows[0]).toContain("Alpha");
  expect(rows[1]).toContain("Café");
  expect(rows[2]).toContain("Straße");
  expect(rows[3]).toContain("Zeta");
});

it("changes alphabetic direction without moving pinned entries below others", async () => {
  const { user } = setup();
  await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "z-a");

  const rows = screen.getAllByRole("listitem").map((row) => row.textContent);
  expect(rows[0]).toContain("Alpha");
  expect(rows[1]).toContain("Zeta");
  expect(rows[2]).toContain("Straße");
  expect(rows[3]).toContain("Café");
});

it("searches Unicode text with normalized and case-folded matching", async () => {
  const { user } = setup();
  const search = screen.getByRole("searchbox", { name: "Search vocabulary" });

  await user.type(search, "strasse");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("Straße")).toBeTruthy();

  await user.clear(search);
  await user.type(search, "cafe\u0301");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("Café")).toBeTruthy();
});

it("adds a term inline and reports empty or duplicate names", async () => {
  const { onChanged, user } = setup();
  const add = vi.spyOn(api, "addDictionaryEntry").mockResolvedValue({
    id: "new", term: "Acronym", expansion: null, starred: false,
  });

  const word = screen.getByRole("textbox", { name: "Term" });
  const addButton = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
  expect(addButton.disabled).toBe(true);

  await user.type(word, "alpha");
  await user.click(addButton);
  expect((await screen.findByRole("alert")).textContent).toContain("already exists");
  expect(add).not.toHaveBeenCalled();

  await user.clear(word);
  await user.type(word, "Acronym");
  await user.type(screen.getByRole("textbox", { name: "Replace with (optional)" }), "Expanded name");
  await user.click(addButton);
  expect(add).toHaveBeenCalledWith("Acronym", "Expanded name");
  expect(onChanged).toHaveBeenCalledOnce();
  expect((word as HTMLInputElement).value).toBe("");
});

it("shows an API failure from adding a term", async () => {
  const { user } = setup();
  vi.spyOn(api, "addDictionaryEntry").mockRejectedValue(new Error("The dictionary is full."));

  await user.type(screen.getByRole("textbox", { name: "Term" }), "Acronym");
  await user.click(screen.getByRole("button", { name: "Add" }));

  expect((await screen.findByRole("alert")).textContent).toBe("The dictionary is full.");
});

it("shows what a replacement becomes", () => {
  setup();
  expect(screen.getByText("Replaced with “First”")).toBeTruthy();
});

it("edits a saved entry and persists its starred state", async () => {
  const { onChanged, user } = setup();
  const update = vi.spyOn(api, "updateDictionaryEntry").mockResolvedValue({
    ...entries[1], term: "Alpha Team", starred: true,
  });

  await user.click(screen.getByRole("button", { name: "Edit Alpha" }));
  const dialog = screen.getByRole("dialog", { name: "Edit term" });
  expect(document.activeElement).toBe(within(dialog).getByLabelText("Term"));
  await user.clear(within(dialog).getByLabelText("Term"));
  await user.type(within(dialog).getByLabelText("Term"), "Alpha Team");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));

  expect(update).toHaveBeenCalledWith("alpha", "Alpha Team", "First", true);
  expect(onChanged).toHaveBeenCalledOnce();
});

it("cancels an edit without changing the saved dictionary", async () => {
  const { onChanged, user } = setup();
  const update = vi.spyOn(api, "updateDictionaryEntry");

  await user.click(screen.getByRole("button", { name: "Edit Alpha" }));
  const dialog = screen.getByRole("dialog", { name: "Edit term" });
  await user.type(within(dialog).getByLabelText("Term"), " unsaved");
  await user.keyboard("{Escape}");

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(update).not.toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();
});

it("toggles a star and confirms before deleting", async () => {
  const { onChanged, user } = setup();
  const update = vi.spyOn(api, "updateDictionaryEntry").mockResolvedValue(entries[3]);
  const remove = vi.spyOn(api, "removeDictionaryEntry").mockResolvedValue({ ok: true });

  await user.click(screen.getByRole("button", { name: "Pin Zeta" }));
  expect(update).toHaveBeenCalledWith("zeta", "Zeta", null, true);

  await user.click(screen.getByRole("button", { name: "Delete Zeta" }));
  const dialog = screen.getByRole("dialog", { name: "Delete term" });
  expect(remove).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  expect(remove).toHaveBeenCalledWith("zeta");
  expect(onChanged).toHaveBeenCalledTimes(2);
});

it("shows separate empty and no-results states", async () => {
  const { user } = setup([]);
  expect(screen.getByText("No terms yet")).toBeTruthy();
  await user.type(screen.getByRole("searchbox", { name: "Search vocabulary" }), "missing");
  expect(screen.getByRole("listitem").textContent).toBe("No matches for ‘missing’.");
});
