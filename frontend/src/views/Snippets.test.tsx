import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Snippet } from "../types";
import { Snippets } from "./Snippets";

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  cleanup();
  vi.restoreAllMocks();
});

const entries: Snippet[] = [
  { id: "zeta", trigger: "Zeta sign-off", body: "Regards,\nZeta", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
  { id: "alpha", trigger: "Alpha reply", body: "First reply", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
  { id: "street", trigger: "Straße intro", body: "Street address", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
];

function setup(items: Snippet[] = entries) {
  const onChanged = vi.fn();
  const user = userEvent.setup();
  render(<Snippets entries={items} onChanged={onChanged} />);
  return { onChanged, user };
}

const titles = () => screen.getAllByRole("listitem").map((row) => row.querySelector(".list-title")?.textContent);
const say = () => screen.getByRole("textbox", { name: "Say this" });
const insert = () => screen.getByRole("textbox", { name: "Text to insert" });

it("sorts snippets by trigger and searches Unicode triggers and saved text", async () => {
  const { user } = setup();
  expect(titles()).toEqual(["“Alpha reply”", "“Straße intro”", "“Zeta sign-off”"]);

  await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "z-a");
  expect(titles()[0]).toBe("“Zeta sign-off”");

  const search = screen.getByRole("searchbox", { name: "Search phrases and text to insert" });
  await user.type(search, "STRASSE");
  expect(titles()).toEqual(["“Straße intro”"]);

  await user.clear(search);
  await user.type(search, "Street address");
  expect(titles()).toEqual(["“Straße intro”"]);
});

it("creates snippets with an exact trigger and preserves multiline text", async () => {
  const { onChanged, user } = setup([]);
  const add = vi.spyOn(api, "addSnippet").mockResolvedValue(entries[0]);

  expect(screen.getByText(/say “my address” and Parello types your full address/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "New insert" }));
  await user.type(say(), "My email");
  expect(screen.getByRole("button", { name: "Add" })).toHaveProperty("disabled", true);
  await user.type(insert(), "  Hello{Shift>}{Enter}{/Shift}Regards ");
  await user.click(screen.getByRole("button", { name: "Add" }));

  expect(add).toHaveBeenCalledWith("My email", "  Hello\nRegards ");
  expect(onChanged).toHaveBeenCalledOnce();
});

it("refuses text over 16,000 characters", async () => {
  const { user } = setup([]);
  const add = vi.spyOn(api, "addSnippet").mockResolvedValue(entries[0]);

  await user.click(screen.getByRole("button", { name: "New insert" }));
  await user.type(say(), "long");
  fireEvent.change(insert(), { target: { value: "x".repeat(16_001) } });
  await user.click(screen.getByRole("button", { name: "Add" }));

  expect(screen.getByText("Text to insert must be 16,000 characters or fewer.")).toBeTruthy();
  expect(add).not.toHaveBeenCalled();
});

it("shows duplicate trigger errors returned by the local API", async () => {
  const { user } = setup([]);
  vi.spyOn(api, "addSnippet").mockRejectedValue(new Error("A snippet with this trigger already exists."));

  await user.click(screen.getByRole("button", { name: "New insert" }));
  await user.type(say(), "My email");
  await user.type(insert(), "new body{Enter}");

  expect(await screen.findByText("A snippet with this trigger already exists.")).toBeTruthy();
});

it("edits a snippet without changing its ID", async () => {
  const { user } = setup();
  const update = vi.spyOn(api, "updateSnippet").mockResolvedValue(entries[1]);

  await user.click(screen.getByRole("button", { name: "Edit Alpha reply" }));
  await user.clear(say());
  await user.type(say(), "Alpha response{Enter}");

  expect(update).toHaveBeenCalledWith("alpha", "Alpha response", "First reply");
});

it("shows no search, count or sorting while there is nothing to search", () => {
  setup([]);
  expect(screen.getByText("Nothing here yet. Use “New insert” to add your first insert.")).toBeTruthy();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByText("0 inserts")).toBeNull();
});

it("says so when nothing matches the search", async () => {
  const { user } = setup();
  await user.type(screen.getByRole("searchbox", { name: "Search phrases and text to insert" }), "missing");
  expect(screen.getByText("Nothing matches “missing”.")).toBeTruthy();
});
