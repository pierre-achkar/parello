import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { Sidebar } from "./Sidebar";

afterEach(cleanup);

it("shows the Parello wordmark and parrot mark", () => {
  render(<Sidebar view="home" onNavigate={vi.fn()} />);

  const brand = screen.getByRole("button", { name: "Parello" });
  expect(brand.getAttribute("title")).toBe("Parello");
  const mark = brand.querySelector(".parello-mark");
  expect(mark?.getAttribute("aria-hidden")).toBe("true");
  expect(mark?.getAttribute("src")).toBe("/parrot-side.svg");
});

it("groups the main destinations, Tools, and footer settings", () => {
  render(<Sidebar view="home" onNavigate={vi.fn()} />);

  const navigation = screen.getByRole("navigation", { name: "Parello" });
  expect(within(navigation).getAllByRole("button").map((button) => button.textContent?.trim()))
    .toEqual(["Home", "Transcribe", "Dictation", "Vocabulary", "Inserts", "Rewrites", "Templates", "Settings"]);
  expect(within(navigation).getByRole("group", { name: "Tools" })).toBeTruthy();
  expect(within(navigation).getByRole("button", { name: "Home" }).getAttribute("aria-current"))
    .toBe("page");
});

it("marks Transcribe as recording while another view is open", () => {
  render(<Sidebar view="home" recording onNavigate={vi.fn()} />);

  expect(screen.getByRole("img", { name: "Recording" })).toBeTruthy();
});

it("says that the recording is paused", () => {
  render(<Sidebar view="home" recording paused onNavigate={vi.fn()} />);

  expect(screen.queryByRole("img", { name: "Recording" })).toBeNull();
  expect(screen.getByRole("img", { name: "Recording paused" }).className).toContain("is-paused");
});
