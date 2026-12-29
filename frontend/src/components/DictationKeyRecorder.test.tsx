import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { bindingFromCodes, bindingText, reservedBinding } from "../dictation/binding";
import { DictationKeyRecorder } from "./DictationKeyRecorder";
import { Modal } from "./ui/Modal";

afterEach(cleanup);

function open(value: string | null = "fn", save: (id: string) => unknown = () => {}) {
  const onClose = vi.fn();
  const onOpenKeyboard = vi.fn(async () => {});
  const onSave = vi.fn();
  const user = userEvent.setup();
  function Host() {
    const [current, setCurrent] = useState(value);
    return <DictationKeyRecorder value={current} onClose={onClose} onOpenKeyboard={onOpenKeyboard}
      onSave={async (id) => { onSave(id); await save(id); setCurrent(id); }} />;
  }
  render(<Host />);
  return { onSave, onClose, onOpenKeyboard, user };
}

const capture = () => screen.getByRole("button", { name: "Press a new shortcut" });
const preset = (name: string) => screen.getByRole("button", { name });
const listening = () => screen.queryByText("Listening… press your shortcut now") !== null;

function press(codes: string[]) {
  fireEvent.click(capture());
  for (const code of codes) fireEvent.keyDown(capture(), { code });
  fireEvent.keyUp(capture(), { code: codes[codes.length - 1] });
}

it("opens idle, so a stray key is not taken as an attempt", () => {
  open("right_option");
  expect(listening()).toBe(false);
  fireEvent.keyDown(document.body, { code: "KeyA" });
  fireEvent.keyUp(document.body, { code: "KeyA" });
  expect(Array.from(document.querySelectorAll(".key-preset"), (item) => item.textContent)).toEqual(["fn", "⌥ Space", "Right ⌘", "F5"]);
  expect(screen.queryByText(/globe/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says what to do about another dictation app, whatever the shortcut is", () => {
  for (const value of ["fn", "alt+space", null]) {
    open(value);
    expect(screen.getByText("Using another dictation app? Turn off its shortcut, or both will type.")).toBeTruthy();
    cleanup();
  }
});

it("applies a preset at once, stays open and can go back", async () => {
  const { onSave, onClose, user } = open();
  expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  await user.click(preset("⌥ Space"));
  expect(onSave).toHaveBeenCalledExactlyOnceWith("alt+space");
  expect(preset("⌥ Space").className).toBe("key-preset is-on");
  expect(onClose).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Back to fn" }));
  expect(onSave).toHaveBeenLastCalledWith("fn");
  expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  [["ShiftLeft"], "left_shift"],
  [["F5"], "f5"],
  [["Fn", "F5"], "f5"],
  [["ControlLeft", "ShiftLeft", "Space"], "ctrl+shift+space"],
  [["ControlLeft", "AltRight"], "ctrl+alt"],
  [["ControlLeft", "Tab"], "ctrl+tab"],
])("records %s and applies it", async (codes, id) => {
  const { onSave } = open();
  press(codes);
  await screen.findByRole("button", { name: /^Back to/ });
  expect(listening()).toBe(false);
  expect(onSave).toHaveBeenCalledExactlyOnceWith(id);
});

it("records keys even when nothing in the dialog is focused, as in WebKit on macOS", async () => {
  const { onSave } = open();
  fireEvent.click(capture());
  fireEvent.keyDown(document.body, { code: "AltRight" });
  fireEvent.keyUp(document.body, { code: "AltRight" });
  expect(onSave).toHaveBeenCalledWith("right_option");
});

it("rejects a bare letter with a reason and keeps the button off", () => {
  const { onSave } = open();
  press(["KeyA"]);
  expect(screen.getByRole("alert").textContent).toBe(
    "A doesn’t work on its own. Add ⌃, ⌥ or ⌘, for example ⌥ A.",
  );
  expect(onSave).not.toHaveBeenCalled();
});

it("shows it is listening again when the box is clicked after a recorded key", async () => {
  open();
  press(["AltRight"]);
  await screen.findByRole("button", { name: /^Back to/ });
  fireEvent.click(capture());
  expect(listening()).toBe(true);
});

it("rejects two ordinary keys", () => {
  open();
  press(["ControlLeft", "KeyA", "KeyB"]);
  expect(screen.getByRole("alert").textContent).toMatch(/combination doesn’t work/);
});

it("refuses a shortcut macOS already uses", () => {
  const { onSave } = open();
  press(["MetaLeft", "Space"]);
  expect(onSave).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toBe("macOS already uses ⌘ Space. Pick something Parello can have to itself.");
});

it("shows a stored reserved shortcut without changing it", () => {
  const { onSave } = open("cmd+space");
  expect(screen.getByRole("alert").textContent).toBe("macOS already uses ⌘ Space. Pick something Parello can have to itself.");
  expect(onSave).not.toHaveBeenCalled();
});

it("shows the fn note and Open Keyboard while fn is chosen", async () => {
  const { onOpenKeyboard, user } = open("fn");
  expect(screen.getByText("To use fn, set “Press the globe (fn) key to” to Do Nothing in System Settings › Keyboard.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open Keyboard" }));
  expect(onOpenKeyboard).toHaveBeenCalledOnce();
  await user.click(preset("F5"));
  expect(screen.queryByText(/globe/)).toBeNull();
});

it("says so when Keyboard settings cannot be opened", async () => {
  const { onOpenKeyboard, user } = open("fn");
  onOpenKeyboard.mockRejectedValue(new Error("Parello could not open that setting."));
  await user.click(screen.getByRole("button", { name: "Open Keyboard" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Parello could not open that setting.");
});

it("saving the preset already in use changes nothing else", async () => {
  const { onSave, user } = open("f5");
  await user.click(preset("F5"));
  expect(onSave).toHaveBeenCalledExactlyOnceWith("f5");
});

it("Escape while listening stops listening and does not save", async () => {
  const onClose = vi.fn();
  const onSave = vi.fn();
  render(<Modal open onClose={onClose} title="Change dictation shortcut"><DictationKeyRecorder value="fn" onSave={onSave} onClose={onClose} /></Modal>);
  expect(document.activeElement).toBe(capture());
  fireEvent.click(capture());
  fireEvent.keyDown(capture(), { code: "Escape", key: "Escape" });
  expect(listening()).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(capture(), { code: "Escape", key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSave).not.toHaveBeenCalled();
});

it("Done while listening closes without saving and lets go of the keyboard", async () => {
  const { onSave, onClose, user } = open();
  fireEvent.click(capture());
  fireEvent.keyDown(capture(), { code: "AltRight" });
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(listening()).toBe(false);
  expect(fireEvent.keyDown(document.body, { code: "KeyA" })).toBe(true);
  expect(onSave).not.toHaveBeenCalled();
});

it("Tab leaves the capture box, and Enter arms it again", async () => {
  const { onSave, user } = open();
  fireEvent.click(capture());
  fireEvent.keyDown(capture(), { code: "ShiftLeft" });
  expect(fireEvent.keyDown(capture(), { code: "Tab" })).toBe(true);
  expect(listening()).toBe(false);
  fireEvent.keyUp(capture(), { code: "ShiftLeft" });
  capture().focus();
  await user.keyboard("{Enter}");
  expect(listening()).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onSave).not.toHaveBeenCalled();
});

it("moving focus or the pointer elsewhere stops listening", async () => {
  const { user } = open();
  fireEvent.click(capture());
  expect(listening()).toBe(true);
  render(<button type="button">elsewhere</button>);
  await user.click(screen.getByRole("button", { name: "elsewhere" }));
  expect(listening()).toBe(false);
});

it("stays open with the reason when saving fails", async () => {
  const { onClose, user } = open("fn", vi.fn(async () => { throw new Error("Parello needs Input Monitoring."); }));
  await user.click(preset("F5"));
  expect((await screen.findByRole("alert")).textContent).toBe("Parello needs Input Monitoring.");
  expect(onClose).not.toHaveBeenCalled();
});

it("offers nothing when the app cannot report the shortcut", () => {
  open(null);
  expect(listening()).toBe(false);
  expect(screen.getByText("Not available")).toBeTruthy();
  expect((preset("fn") as HTMLButtonElement).disabled).toBe(true);
});

it.each(["cmd+space", "cmd+c", "cmd+v"])("%s belongs to macOS", (id) => expect(reservedBinding(id)).toBe(true));
it.each(["fn", "alt+space", "right_command", "f5"])("%s is free", (id) => expect(reservedBinding(id)).toBe(false));

it("maps held keys and labels bindings", () => {
  expect(bindingFromCodes(["MetaRight"])).toEqual({ identifier: "right_command" });
  expect(bindingFromCodes(["AltLeft", "KeyD"])).toEqual({ identifier: "alt+d" });
  expect(bindingFromCodes(["F19"])).toEqual({ identifier: "f19" });
  expect(bindingFromCodes(["Fn"])).toEqual({ identifier: "fn" });
  expect(bindingText("ctrl+shift+space")).toBe("⌃⇧Space");
  expect(bindingText("ctrl+alt")).toBe("⌃⌥");
  expect(bindingText("left_shift")).toBe("Left ⇧");
  expect(bindingText("f5")).toBe("F5");
});
