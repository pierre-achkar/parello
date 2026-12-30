import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { Modal } from "./Modal";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function ModalHarness() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button onClick={() => setOpen(true)}>Open settings</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Settings">
        <button>Shortcuts</button>
        <button>Microphone</button>
      </Modal>
    </>
  );
}

function NestedModalHarness({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [outerOpen, setOuterOpen] = useState(true);
  const [innerOpen, setInnerOpen] = useState(initiallyOpen);

  return (
    <>
      <button>Workspace opener</button>
      <Modal open={outerOpen} onClose={() => setOuterOpen(false)} title="Outer">
        <button onClick={() => setInnerOpen(true)}>Open inner</button>
        <Modal open={innerOpen} onClose={() => setInnerOpen(false)} title="Inner">
          <button>Inner action</button>
        </Modal>
      </Modal>
    </>
  );
}

it("focuses the dialog and returns focus to its opener after Escape", async () => {
  const user = userEvent.setup();
  render(<ModalHarness />);
  const opener = screen.getByRole("button", { name: "Open settings" });

  await user.click(opener);

  expect(screen.getByRole("dialog", { name: "Settings" }).getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close settings" }));

  await user.keyboard("{Escape}");

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("holds the page behind still until the last dialog is closed", async () => {
  const page = document.documentElement;
  // The page has a scroll bar that is 10 px wide.
  vi.spyOn(page, "clientWidth", "get").mockReturnValue(window.innerWidth - 10);
  const user = userEvent.setup();
  render(<NestedModalHarness initiallyOpen />);

  expect([page.style.overflow, document.body.style.paddingRight]).toEqual(["hidden", "10px"]);
  await user.keyboard("{Escape}");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect([page.style.overflow, document.body.style.paddingRight]).toEqual(["hidden", "10px"]);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect([page.style.overflow, document.body.style.paddingRight]).toEqual(["", ""]);
});

it("traps Tab and Shift+Tab within the dialog", async () => {
  const user = userEvent.setup();
  render(<ModalHarness />);
  await user.click(screen.getByRole("button", { name: "Open settings" }));
  const close = screen.getByRole("button", { name: "Close settings" });
  const microphone = screen.getByRole("button", { name: "Microphone" });

  await user.tab({ shift: true });
  expect(document.activeElement).toBe(microphone);

  await user.tab();
  expect(document.activeElement).toBe(close);
});

it("keeps the innermost dialog active when nested dialogs mount open together", async () => {
  const user = userEvent.setup();
  render(<NestedModalHarness initiallyOpen />);

  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close inner" }));
  const innerBackdrop = screen.getByRole("dialog", { name: "Inner" }).parentElement;
  const outerDialog = document.querySelector<HTMLElement>('.flow-modal[aria-hidden="true"]')!;
  const outerBackdrop = outerDialog?.parentElement;
  expect(Number(innerBackdrop?.style.zIndex)).toBeGreaterThan(Number(outerBackdrop?.style.zIndex));
  expect(outerDialog.getAttribute("aria-hidden")).toBe("true");
  await user.keyboard("{Escape}");

  expect(screen.getByRole("dialog", { name: "Outer" }).getAttribute("aria-hidden")).toBeNull();
  expect(screen.queryByRole("dialog", { name: "Inner" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close outer" }));
});

it("returns focus to the parent control when closing an interactively opened nested dialog", async () => {
  const user = userEvent.setup();
  render(<NestedModalHarness />);
  const opener = screen.getByRole("button", { name: "Open inner" });

  await user.click(opener);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close inner" }));

  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog", { name: "Outer" })).toBeTruthy();
  expect(document.activeElement).toBe(opener);
});
