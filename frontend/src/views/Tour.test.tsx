import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import type { View } from "../hooks/useRoute";
import { placeCard, Tour, type TourProps } from "./Tour";

const CARD = { width: 368, height: 200 };
const bar = { x: 400, y: 700, width: 212, height: 80 };

// jsdom has neither.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  Element.prototype.scrollIntoView = () => {};
});

/** An element with a place in the page, as `[left, top, width, height]`. */
function place(parent: Element, className: string, box: number[], current = false) {
  const node = parent.appendChild(document.createElement("button"));
  node.className = className;
  node.dataset.box = box.join(",");
  if (current) node.setAttribute("aria-current", "page");
  return node;
}

let page: HTMLElement;
beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [x, y, width, height] = this.classList.contains("tour__card") ? [0, 0, CARD.width, CARD.height]
      : ((this as HTMLElement).dataset.box ?? "0,0,0,0").split(",").map(Number);
    return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height } as DOMRect;
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  page = document.body.appendChild(document.createElement("div"));
});
afterEach(() => { cleanup(); page.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

function setup(patch: Partial<TourProps> = {}, start: View = "home") {
  const onShow = vi.fn(), onEnd = vi.fn(), onFlowBar = patch.onFlowBar ?? vi.fn(async (active: boolean) => (active ? bar : null));
  function Host() {
    const [view, setView] = useState(start);
    return <Tour view={view} shortcut="fn" speechReady {...patch} onFlowBar={onFlowBar} onEnd={onEnd} onShow={(next) => { onShow(next); setView(next); }} />;
  }
  const view = render(<Host />);
  return { ...view, onShow, onEnd, onFlowBar };
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = async (name: string) => { await act(async () => { fireEvent.click(button(name)); }); };
const to = async (stop: number) => { for (let i = 1; i < stop; i++) await press("Next"); };
const rings = () => [...document.querySelectorAll(".tour__ring")]
  .map((r) => ["x", "y", "width", "height"].map((name) => Number(r.getAttribute(name))));
const card = () => document.querySelector<HTMLElement>(".tour__card")!;
const title = () => screen.getByRole("heading").textContent;

it("places the card on the wanted side, centred below and above, top aligned beside", () => {
  const anchor = { x: 400, y: 300, width: 100, height: 50 }, size = { width: 200, height: 100 }, space = { width: 1000, height: 800 };
  expect(placeCard(anchor, "below", size, space)).toEqual({ x: 350, y: 366 });
  expect(placeCard(anchor, "above", size, space)).toEqual({ x: 350, y: 184 });
  expect(placeCard(anchor, "right", size, space)).toEqual({ x: 516, y: 300 });
  expect(placeCard(anchor, "left", size, space)).toEqual({ x: 184, y: 300 });
});
it("takes the first other side that fits: below, above, right, left", () => {
  const size = { width: 200, height: 100 }, space = { width: 1000, height: 400 };
  // Too low for below: above.
  expect(placeCard({ x: 400, y: 300, width: 100, height: 50 }, "below", size, space)).toEqual({ x: 350, y: 184 });
  // Too high for above: below.
  expect(placeCard({ x: 400, y: 20, width: 100, height: 50 }, "above", size, space)).toEqual({ x: 350, y: 86 });
  // Neither: right, then left.
  expect(placeCard({ x: 400, y: 100, width: 100, height: 220 }, "below", size, space)).toEqual({ x: 516, y: 100 });
  expect(placeCard({ x: 800, y: 100, width: 100, height: 220 }, "below", size, space)).toEqual({ x: 584, y: 100 });
});
it("keeps the card inside the window, also when no side fits", () => {
  const size = { width: 200, height: 100 }, space = { width: 500, height: 300 };
  expect(placeCard({ x: 0, y: 20, width: 60, height: 40 }, "below", size, space)).toEqual({ x: 16, y: 76 });
  expect(placeCard({ x: 440, y: 20, width: 60, height: 40 }, "below", size, space)).toEqual({ x: 284, y: 76 });
  expect(placeCard({ x: 10, y: 260, width: 40, height: 40 }, "right", size, space)).toEqual({ x: 66, y: 184 });
  expect(placeCard({ x: 0, y: 0, width: 500, height: 300 }, "below", size, space)).toEqual({ x: 284, y: 184 });
});

it("walks through the six stops and shows the page of each", async () => {
  const { onShow, onEnd } = setup();
  const seen = [];
  for (let n = 1; n <= 6; n++) {
    seen.push(title());
    expect(screen.getByText(`${n} of 6`)).toBeTruthy();
    if (n < 6) await press("Next");
  }
  expect(seen).toEqual(["This is Home", "Record a meeting", "Dictate anywhere", "Make it yours", "The Flow Bar", "Settings"]);
  expect(onShow.mock.calls).toEqual([["meetings"], ["dictation"], ["home"]]);
  expect(screen.queryByRole("button", { name: "Skip tour" })).toBeNull();
  const dialog = screen.getByRole("dialog", { name: "Settings" });
  expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toContain("Models, permissions");
  await press("Done");
  expect(onEnd).toHaveBeenCalledOnce();
});
it("names the user's own shortcut, and Back returns", async () => {
  const { onShow } = setup({ shortcut: "Right Option" }, "meetings");
  expect(onShow.mock.calls).toEqual([["home"]]);
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  await to(3);
  expect(document.querySelector("b")!.textContent).toBe("Right Option");
  await press("Back");
  expect(title()).toBe("Record a meeting");
  await press("Back");
  expect(title()).toBe("This is Home");
  expect(document.activeElement).toBe(button("Next"));
});
it("says that dictation and the Flow Bar wait for the speech model only while it is missing", async () => {
  const said = async () => {
    await to(3);
    const dictate = document.querySelector(".tour__say p")!.textContent;
    await to(3);
    return [dictate, document.querySelector(".tour__say p")!.textContent];
  };
  setup({ speechReady: false });
  expect(await said()).toEqual([
    "As soon as my speech model is ready, hold fn in any app, talk, and let go. I type it where your cursor is. What you dictated is listed on this page.",
    "As soon as my speech model is ready, this small bar stays at the edge of your screen. Point at it to dictate or record without opening this window.",
  ]);
  cleanup();
  setup();
  expect(await said()).toEqual([
    "Hold fn in any app, talk, and let go. I type it where your cursor is. What you dictated is listed on this page.",
    "This small bar stays at the edge of your screen. Point at it to dictate or record without opening this window.",
  ]);
});
it("starts on Next, and ends with Skip tour or Escape", async () => {
  const { onEnd } = setup();
  expect(document.activeElement).toBe(button("Next"));
  await press("Skip tour");
  const cancel = new Event("cancel", { cancelable: true });
  act(() => { screen.getByRole("dialog").dispatchEvent(cancel); });
  expect(cancel.defaultPrevented).toBe(true);
  expect(onEnd).toHaveBeenCalledTimes(2);
});

it("rings each target 6px larger, several cards as one, and leaves a missing one dark", async () => {
  place(page, "sidebar", [0, 0, 0, 0]);
  place(page.firstElementChild!, "", [10, 100, 200, 30], true);
  place(page, "tnew__card", [300, 100, 200, 150]);
  place(page, "tnew__card", [520, 100, 200, 180]);
  setup();
  await to(2);
  expect(rings()).toEqual([[4, 94, 212, 42], [294, 94, 432, 192]]);
  expect(card().style.top).toBe("302px");
  await press("Next"); // no .dc-shortcut in the page
  expect(rings()).toEqual([[4, 94, 212, 42]]);
});
it("puts the focus back on the sidebar's current item when it ends", () => {
  const sidebar = place(page, "sidebar", [0, 0, 0, 0]);
  const current = place(sidebar, "", [0, 0, 10, 10], true);
  setup().unmount();
  expect(document.activeElement).toBe(current);
});

it("opens the Flow Bar, keeps asking while the window has the focus, and closes it on leaving", async () => {
  vi.useFakeTimers();
  const { onFlowBar, unmount } = setup();
  await to(5);
  expect(onFlowBar).toHaveBeenCalledExactlyOnceWith(true);
  expect(rings()).toEqual([[394, 694, 224, 92]]);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(onFlowBar).toHaveBeenCalledTimes(2);
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(onFlowBar).toHaveBeenCalledTimes(2);
  await press("Next");
  expect(vi.mocked(onFlowBar).mock.calls.slice(2)).toEqual([[false]]);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  await press("Back");
  unmount();
  expect(vi.mocked(onFlowBar).mock.calls.slice(3)).toEqual([[true], [false]]);
});
it("puts the card in the middle when the Flow Bar is not over the page or cannot be asked", async () => {
  const { unmount } = setup({ onFlowBar: vi.fn(async () => null) });
  await to(5);
  expect(rings()).toEqual([]);
  expect([card().style.left, card().style.top]).toEqual([`${(window.innerWidth - CARD.width) / 2}px`, `${(window.innerHeight - CARD.height) / 2}px`]);
  unmount();
  setup({ onFlowBar: vi.fn(async () => { throw new Error("no bridge"); }) });
  await to(5);
  expect(rings()).toEqual([]);
});
it("leaves the card where it was until the Flow Bar answers, and ignores a late answer", async () => {
  let answer!: (box: typeof bar) => void;
  place(page, "navgroup", [0, 300, 200, 100]);
  setup({ onFlowBar: vi.fn((active: boolean) => (active ? new Promise<typeof bar>((resolve) => { answer = resolve; }) : Promise.resolve(null))) });
  await to(4);
  const before = [rings(), card().style.cssText];
  await press("Next");
  expect([rings(), card().style.cssText]).toEqual(before);
  await press("Next");
  await act(async () => { answer(bar); });
  expect(title()).toBe("Settings");
  expect(rings()).toEqual([]);
});
