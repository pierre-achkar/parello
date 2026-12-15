import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { bindingFromCodes, bindingText } from "../dictation/binding";
import { DictationKeyRecorder } from "./DictationKeyRecorder";

afterEach(cleanup);

async function listen(value = "fn") {
  const onSave = vi.fn();
  const user = userEvent.setup();
  render(<DictationKeyRecorder value={value} onSave={onSave} />);
  await user.click(screen.getByRole("button", { name: /Change$/ }));
  return { onSave, user, button: screen.getByRole("button", { name: "Press a key…" }) };
}

function press(button: HTMLElement, codes: string[]) {
  for (const code of codes) fireEvent.keyDown(button, { code });
  fireEvent.keyUp(button, { code: codes[codes.length - 1] });
}

it("shows the current key and the fn note", () => {
  render(<DictationKeyRecorder value="fn" onSave={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Dictation key: fn. Change" })).toBeTruthy();
  expect(screen.getByText("To use fn, set “Press the globe (fn) key to” to Do Nothing in System Settings › Keyboard.")).toBeTruthy();
});

it("does not show the fn note for another key", () => {
  render(<DictationKeyRecorder value="right_option" onSave={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Dictation key: Right ⌥. Change" })).toBeTruthy();
  expect(screen.queryByText(/globe/)).toBeNull();
});

it("saves a single modifier on the side that was pressed", async () => {
  const { onSave, button } = await listen();
  press(button, ["ShiftLeft"]);
  await waitFor(() => expect(onSave).toHaveBeenCalledWith("left_shift"));
});

it("saves a function key", async () => {
  const { onSave, button } = await listen();
  press(button, ["F5"]);
  await waitFor(() => expect(onSave).toHaveBeenCalledWith("f5"));
});

it("commits the keys held on the first release as a combination", async () => {
  const { onSave, button } = await listen();
  fireEvent.keyDown(button, { code: "ControlLeft" });
  fireEvent.keyDown(button, { code: "AltRight" });
  fireEvent.keyUp(button, { code: "AltRight" });
  fireEvent.keyUp(button, { code: "ControlLeft" });
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  expect(onSave).toHaveBeenCalledWith("ctrl+alt");
});

it("saves modifiers plus one ordinary key", async () => {
  const { onSave, button } = await listen();
  press(button, ["ControlLeft", "ShiftLeft", "Space"]);
  await waitFor(() => expect(onSave).toHaveBeenCalledWith("ctrl+shift+space"));
});

it("rejects a bare letter with a reason and saves nothing", async () => {
  const { onSave, button } = await listen();
  press(button, ["KeyA"]);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "A single letter or number would type into your document. Add a modifier, or choose fn, a modifier key, or F1–F19.",
  );
  expect(onSave).not.toHaveBeenCalled();
});

it("rejects two ordinary keys", async () => {
  const { onSave, button } = await listen();
  press(button, ["ControlLeft", "KeyA", "KeyB"]);
  expect((await screen.findByRole("alert")).textContent).toMatch(/not supported/);
  expect(onSave).not.toHaveBeenCalled();
});

it("offers Use fn while listening because WebKit may not report fn", async () => {
  const { onSave, user } = await listen("f5");
  await user.click(screen.getByRole("button", { name: "Use fn" }));
  expect(onSave).toHaveBeenCalledWith("fn");
});

it("Escape cancels listening without saving", async () => {
  const { onSave, button } = await listen();
  fireEvent.keyDown(button, { code: "Escape" });
  expect(screen.queryByRole("button", { name: "Press a key…" })).toBeNull();
  expect(onSave).not.toHaveBeenCalled();
});

it("records keys even when the button is not focused, as in WebKit on macOS", async () => {
  const { onSave, button } = await listen();
  button.blur();
  press(document.body, ["AltRight"]);
  await waitFor(() => expect(onSave).toHaveBeenCalledWith("right_option"));
});

it("leaving the recorder cancels listening", async () => {
  const { user } = await listen();
  render(<button type="button">elsewhere</button>);
  await user.click(screen.getByRole("button", { name: "elsewhere" }));
  expect(screen.queryByRole("button", { name: "Press a key…" })).toBeNull();
});

it("shows a save failure", async () => {
  const user = userEvent.setup();
  render(<DictationKeyRecorder value="fn" onSave={() => { throw new Error("Parello needs Input Monitoring."); }} />);
  await user.click(screen.getByRole("button", { name: /Change$/ }));
  await user.click(screen.getByRole("button", { name: "Use fn" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Parello needs Input Monitoring.");
});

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
