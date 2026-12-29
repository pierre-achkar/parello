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

it("adds a term with what to change it to", async () => {
  const { onChanged, user } = setup();
  const add = vi.spyOn(api, "addDictionaryEntry").mockResolvedValue(entries[0]);

  await user.click(screen.getByRole("button", { name: "New term" }));
  expect(screen.getByRole("textbox", { name: "Parello writes" })).toHaveProperty("maxLength", 80);
  expect(screen.getByRole("textbox", { name: "Change to" })).toHaveProperty("maxLength", 120);
  await user.type(screen.getByRole("textbox", { name: "Parello writes" }), " Acronym ");
  await user.type(screen.getByRole("textbox", { name: "Change to" }), "Abbreviation{Enter}");

  expect(add).toHaveBeenCalledWith("Acronym", "Abbreviation");
  expect(onChanged).toHaveBeenCalledOnce();
});

it("needs both fields before a term can be added", async () => {
  const { user } = setup();
  const add = vi.spyOn(api, "addDictionaryEntry").mockResolvedValue(entries[0]);

  await user.click(screen.getByRole("button", { name: "New term" }));
  await user.type(screen.getByRole("textbox", { name: "Parello writes" }), "Acronym{Enter}");
  expect(add).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Add" })).toHaveProperty("disabled", true);
  await user.type(screen.getByRole("textbox", { name: "Change to" }), "Abbreviation");
  expect(screen.getByRole("button", { name: "Add" })).toHaveProperty("disabled", false);
});

it("marks terms that were saved alone as having no effect yet", () => {
  setup();
  expect(screen.getAllByText("No effect yet. Add what to change it to.")).toHaveLength(2);
  expect(screen.getByText("Replaced with “First”")).toBeTruthy();
});

it("lets a term saved alone be completed", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateDictionaryEntry").mockResolvedValue(entries[0]);

  await user.click(screen.getByRole("button", { name: "Edit Zeta" }));
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  await user.type(screen.getByRole("textbox", { name: "Change to" }), "Z{Enter}");

  expect(update).toHaveBeenCalledWith("zeta", "Zeta", "Z", false);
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
  await user.type(screen.getByRole("textbox", { name: "Parello writes" }), " Team{Enter}");

  expect(update).toHaveBeenCalledWith("alpha", "Alpha Team", "First", true);
});

it("shows no search, count or sorting while there is nothing to search", () => {
  setup([]);
  expect(screen.getByText("Nothing here yet. Use “New term” to add your first term.")).toBeTruthy();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByText("0 terms")).toBeNull();
});

it("says so when nothing matches the search", async () => {
  const { user } = setup();
  await user.type(screen.getByRole("searchbox", { name: "Search your vocabulary" }), "missing");
  expect(screen.getByText("Nothing matches “missing”.")).toBeTruthy();
});
