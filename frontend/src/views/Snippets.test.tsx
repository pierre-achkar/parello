import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Snippet } from "../types";
import { Snippets } from "./Snippets";

afterEach(() => {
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

it("sorts snippets by trigger and searches Unicode triggers and saved text", async () => {
  const { user } = setup();
  expect(screen.getAllByRole("listitem").map((row) => row.querySelector(".list-title")?.textContent)).toEqual([
    "“Alpha reply”", "“Straße intro”", "“Zeta sign-off”",
  ]);

  await user.selectOptions(screen.getByRole("combobox", { name: "Sort by" }), "z-a");
  expect(screen.getAllByRole("listitem")[0].textContent).toContain("Zeta sign-off");

  const search = screen.getByRole("searchbox", { name: "Search inserts" });
  await user.type(search, "STRASSE");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText(/Straße intro/)).toBeTruthy();

  await user.clear(search);
  await user.type(search, "Street address");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText(/Straße intro/)).toBeTruthy();
});

it("creates snippets with an exact trigger and preserves multiline text", async () => {
  const { onChanged, user } = setup([]);
  const body = "Hello, Visit https://example.invalid Regards";
  const add = vi.spyOn(api, "addSnippet").mockResolvedValue({
    ...entries[0], id: "new", trigger: "My email", body,
  });

  expect(screen.getByText(/Exact match only/)).toBeTruthy();
  const addButton = screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
  expect(addButton.disabled).toBe(true);
  await user.type(screen.getByRole("textbox", { name: "Say this" }), "My email");
  await user.type(screen.getByRole("textbox", { name: "Text to insert" }), body);
  await user.click(addButton);

  expect(add).toHaveBeenCalledWith("My email", body);
  expect(onChanged).toHaveBeenCalledOnce();
});

it("shows duplicate trigger errors returned by the local API", async () => {
  const { user } = setup([]);
  const add = vi.spyOn(api, "addSnippet").mockRejectedValue(
    new Error("A snippet with this trigger already exists."),
  );

  await user.type(screen.getByRole("textbox", { name: "Say this" }), "My email");
  await user.type(screen.getByRole("textbox", { name: "Text to insert" }), "new body");
  await user.click(screen.getByRole("button", { name: "Add" }));

  expect((await screen.findByRole("alert")).textContent).toContain("already exists");
  expect(add).toHaveBeenCalledOnce();
});

it("edits a snippet without changing its ID and confirms before deleting", async () => {
  const { onChanged, user } = setup();
  const update = vi.spyOn(api, "updateSnippet").mockResolvedValue({
    ...entries[1], trigger: "Alpha response", body: "Updated\nbody",
  });
  const remove = vi.spyOn(api, "removeSnippet").mockResolvedValue({ ok: true });

  await user.click(screen.getByRole("button", { name: "Edit Alpha reply" }));
  const dialog = screen.getByRole("dialog", { name: "Edit insert" });
  expect(document.activeElement).toBe(within(dialog).getByLabelText("Say this"));
  await user.clear(within(dialog).getByLabelText("Say this"));
  await user.type(within(dialog).getByLabelText("Say this"), "Alpha response");
  await user.clear(within(dialog).getByLabelText("Text to insert"));
  await user.type(within(dialog).getByLabelText("Text to insert"), "Updated\nbody");
  await user.click(within(dialog).getByRole("button", { name: "Save" }));

  expect(update).toHaveBeenCalledWith("alpha", "Alpha response", "Updated\nbody");
  await user.click(screen.getByRole("button", { name: "Delete Zeta sign-off" }));
  const confirmation = screen.getByRole("dialog", { name: "Delete insert" });
  expect(remove).not.toHaveBeenCalled();
  await user.click(within(confirmation).getByRole("button", { name: "Delete" }));
  expect(remove).toHaveBeenCalledWith("zeta");
  expect(onChanged).toHaveBeenCalledTimes(2);
});

it("shows separate empty and no-results states", async () => {
  const { user } = setup([]);
  expect(screen.getByText("No inserts yet")).toBeTruthy();
  await user.type(screen.getByRole("searchbox", { name: "Search inserts" }), "missing");
  expect(screen.getByRole("listitem").textContent).toBe("No matches for ‘missing’.");
});
