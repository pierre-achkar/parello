import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Alert } from "./Alert";
import { ConfirmModal } from "./ConfirmModal";
import { Modal } from "./Modal";

afterEach(cleanup);

it("announces errors at once and warnings politely", () => {
  render(<><Alert tone="error" title="Broken">Fix it.</Alert><Alert tone="warn" title="Careful">Look.</Alert></>);
  expect(screen.getByRole("alert").textContent).toContain("Broken");
  expect(screen.getByRole("status").textContent).toContain("Careful");
});

it("starts on Cancel, and Escape cancels", async () => {
  const onCancel = vi.fn(), onConfirm = vi.fn();
  render(<ConfirmModal open title="Remove this recording?" confirmLabel="Remove" onCancel={onCancel} onConfirm={onConfirm}>Sure?</ConfirmModal>);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.keyboard("{Escape}");
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();
});

it("adds a class and lets a header action replace the close button", () => {
  render(<Modal open title="Edit" onClose={() => {}} className="ed-modal" headerAction={<button type="button">Delete</button>}>Body</Modal>);
  expect(screen.getByRole("dialog").className).toContain("ed-modal");
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close edit" })).toBeNull();
});
