import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { bindingFromCodes, bindingText, reservedBinding } from "../dictation/binding";
import { DictationKeyRecorder } from "./DictationKeyRecorder";
import { Toasts } from "./ui/Toast";
import { Modal } from "./ui/Modal";

afterEach(cleanup);

function open(value: string | null = "fn", onSave: (id: string) => unknown = vi.fn()) {
  const onClose = vi.fn();
  const onOpenKeyboard = vi.fn(async () => {});
  const user = userEvent.setup();
  render(<><DictationKeyRecorder value={value} onSave={onSave} onClose={onClose} onOpenKeyboard={onOpenKeyboard} /><Toasts /></>);
  return { onSave, onClose, onOpenKeyboard, user };
}

const capture = () => screen.getByRole("button", { name: "Press a new shortcut" });
const use = () => screen.getByRole("button", { name: "Use this shortcut" }) as HTMLButtonElement;
const preset = (name: string) => screen.getByRole("button", { name });
const listening = () => screen.queryByText("Listening… press your shortcut now") !== null;

function press(codes: string[]) {
  for (const code of codes) fireEvent.keyDown(capture(), { code });
  fireEvent.keyUp(capture(), { code: codes[codes.length - 1] });
}

it("opens listening, with four presets and nothing to save", () => {
  open("right_option");
  expect(listening()).toBe(true);
  expect(Array.from(document.querySelectorAll(".key-preset"), (item) => item.textContent)).toEqual(["fn", "⌥ Space", "Right ⌘", "F5"]);
  expect(use().disabled).toBe(true);
  expect(screen.queryByText(/globe/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("saves a preset once, only after Use this shortcut", async () => {
  const { onSave, onClose, user } = open();
  await user.click(preset("⌥ Space"));
  expect(preset("⌥ Space").className).toBe("key-preset is-on");
  expect(onSave).not.toHaveBeenCalled();
  await user.click(use());
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(onSave).toHaveBeenCalledWith("alt+space");
  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.getByText("Hold ⌥ Space to dictate")).toBeTruthy();
});

it.each([
  [["ShiftLeft"], "left_shift"],
  [["F5"], "f5"],
  [["ControlLeft", "ShiftLeft", "Space"], "ctrl+shift+space"],
  [["ControlLeft", "AltRight"], "ctrl+alt"],
  [["ControlLeft", "Tab"], "ctrl+tab"],
])("records %s and saves it on Use this shortcut", async (codes, id) => {
  const { onSave, user } = open();
  press(codes);
  expect(listening()).toBe(false);
  expect(onSave).not.toHaveBeenCalled();
  await user.click(use());
  expect(onSave).toHaveBeenCalledExactlyOnceWith(id);
});

it("records keys even when nothing in the dialog is focused, as in WebKit on macOS", async () => {
  const { onSave, user } = open();
  fireEvent.keyDown(document.body, { code: "AltRight" });
  fireEvent.keyUp(document.body, { code: "AltRight" });
  await user.click(use());
  expect(onSave).toHaveBeenCalledWith("right_option");
});

it("rejects a bare letter with a reason and keeps the button off", () => {
  const { onSave } = open();
  press(["KeyA"]);
  expect(screen.getByRole("alert").textContent).toBe(
    "A single letter or number would type into your document. Add a modifier, or choose fn, a modifier key, or F1–F19.",
  );
  expect(use().disabled).toBe(true);
  expect(onSave).not.toHaveBeenCalled();
});

it("rejects two ordinary keys", () => {
  open();
  press(["ControlLeft", "KeyA", "KeyB"]);
  expect(screen.getByRole("alert").textContent).toMatch(/not supported/);
});

it("refuses a shortcut macOS already uses", () => {
  open();
  press(["MetaLeft", "Space"]);
  expect(screen.getByRole("alert").textContent).toBe("macOS already uses ⌘ Space. Pick something Parello can have to itself.");
  expect(use().disabled).toBe(true);
});

it("shows a stored reserved shortcut without changing it", () => {
  const { onSave } = open("cmd+space");
  expect(screen.getByRole("alert").textContent).toBe("macOS already uses ⌘ Space. Pick something Parello can have to itself.");
  expect(use().disabled).toBe(true);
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
  await user.click(use());
  expect(onSave).toHaveBeenCalledExactlyOnceWith("f5");
});

it("Escape while listening stops listening and does not save", async () => {
  const onClose = vi.fn();
  const onSave = vi.fn();
  render(<Modal open onClose={onClose} title="Change dictation shortcut"><DictationKeyRecorder value="fn" onSave={onSave} onClose={onClose} /></Modal>);
  expect(document.activeElement).toBe(capture());
  fireEvent.keyDown(capture(), { code: "Escape", key: "Escape" });
  expect(listening()).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(capture(), { code: "Escape", key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSave).not.toHaveBeenCalled();
});

it("Cancel while listening closes without saving and lets go of the keyboard", async () => {
  const { onSave, onClose, user } = open();
  fireEvent.keyDown(capture(), { code: "AltRight" });
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(listening()).toBe(false);
  expect(fireEvent.keyDown(document.body, { code: "KeyA" })).toBe(true);
  expect(onSave).not.toHaveBeenCalled();
});

it("Tab leaves the capture box, and Enter arms it again", async () => {
  const { onSave, user } = open();
  fireEvent.keyDown(capture(), { code: "ShiftLeft" });
  expect(fireEvent.keyDown(capture(), { code: "Tab" })).toBe(true);
  expect(listening()).toBe(false);
  fireEvent.keyUp(capture(), { code: "ShiftLeft" });
  expect(use().disabled).toBe(true);
  capture().focus();
  await user.keyboard("{Enter}");
  expect(listening()).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onSave).not.toHaveBeenCalled();
});

it("moving focus or the pointer elsewhere stops listening", async () => {
  const { user } = open();
  render(<button type="button">elsewhere</button>);
  await user.click(screen.getByRole("button", { name: "elsewhere" }));
  expect(listening()).toBe(false);
});

it("stays open with the reason when saving fails", async () => {
  const { onClose, user } = open("fn", vi.fn(async () => { throw new Error("Parello needs Input Monitoring."); }));
  await user.click(preset("F5"));
  await user.click(use());
  expect((await screen.findByRole("alert")).textContent).toBe("Parello needs Input Monitoring.");
  expect(onClose).not.toHaveBeenCalled();
});

it("offers nothing when the app cannot report the shortcut", () => {
  open(null);
  expect(listening()).toBe(false);
  expect(screen.getByText("Not available")).toBeTruthy();
  expect((preset("fn") as HTMLButtonElement).disabled).toBe(true);
  expect(use().disabled).toBe(true);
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
