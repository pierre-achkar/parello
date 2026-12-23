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

it("scrolls the current item into view when the bar is too narrow for all of them", () => {
  const box = (left: number, right: number) => ({ left, right }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "NAV" ? box(50, 700) : this.textContent === "Templates" ? box(690, 800) : box(60, 120);
  });
  const { rerender } = render(<Sidebar view="home" onNavigate={vi.fn()} />);
  const bar = screen.getByRole("navigation", { name: "Parello" });
  expect(bar.scrollLeft).toBe(0);
  rerender(<Sidebar view="templates" onNavigate={vi.fn()} />);
  expect(bar.scrollLeft).toBe(100);
  bar.scrollLeft = 0;
  window.dispatchEvent(new Event("resize"));
  expect(bar.scrollLeft).toBe(100);
  vi.restoreAllMocks();
});

it("shows running background work above Settings", () => {
  render(<Sidebar view="home" onNavigate={vi.fn()} status={<button>Writing brief</button>} />);

  expect(screen.getAllByRole("button").slice(-2).map((button) => button.textContent)).toEqual(["Writing brief", "Settings"]);
});
