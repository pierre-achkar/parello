import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { DictionaryEntry } from "../types";
import { Dictionary } from "./Dictionary";

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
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

const titles = () => screen.getAllByRole("listitem").map((row) => row.querySelector(".list-title")?.textContent);

it("sorts by term both ways and ignores stored pins", async () => {
  const { user } = setup();
  expect(titles()).toEqual(["Alpha", "Café", "Straße", "Zeta"]);
  await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "z-a");
  expect(titles()).toEqual(["Zeta", "Straße", "Café", "Alpha"]);
  expect(screen.queryByRole("button", { name: /pin/i })).toBeNull();
});

it("searches Unicode text with normalized and case-folded matching", async () => {
  const { user } = setup();
  const search = screen.getByRole("searchbox", { name: "Search your vocabulary" });

  await user.type(search, "strasse");
  expect(titles()).toEqual(["Straße"]);

  await user.clear(search);
  await user.type(search, "cafe\u0301");
  expect(titles()).toEqual(["Café"]);
});

it("adds a term, sending an empty replacement as none", async () => {
  const { onChanged, user } = setup();
  const add = vi.spyOn(api, "addDictionaryEntry").mockResolvedValue(entries[0]);

  await user.click(screen.getByRole("button", { name: "Add term" }));
  expect(screen.getByRole("textbox", { name: "Term" })).toHaveProperty("maxLength", 80);
  expect(screen.getByRole("textbox", { name: "Replace with (optional)" })).toHaveProperty("maxLength", 120);
  await user.type(screen.getByRole("textbox", { name: "Term" }), " Acronym {Enter}");

  expect(add).toHaveBeenCalledWith("Acronym", null);
  expect(onChanged).toHaveBeenCalledOnce();
});

it("shows what a replacement becomes", () => {
  setup();
  expect(screen.getByText("Replaced with “First”")).toBeTruthy();
  expect(screen.getByText("4 terms")).toBeTruthy();
});

it("edits a saved entry and keeps its stored pin", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateDictionaryEntry").mockResolvedValue(entries[1]);

  await user.click(screen.getByRole("button", { name: "Edit Alpha" }));
  await user.type(screen.getByRole("textbox", { name: "Term" }), " Team{Enter}");

  expect(update).toHaveBeenCalledWith("alpha", "Alpha Team", "First", true);
});

it("shows separate empty and no-results states", async () => {
  const { user } = setup([]);
  expect(screen.getByText("Nothing here yet. Use “Add term” to add your first term.")).toBeTruthy();
  await user.type(screen.getByRole("searchbox", { name: "Search your vocabulary" }), "missing");
  expect(screen.getByText("Nothing matches “missing”.")).toBeTruthy();
});
