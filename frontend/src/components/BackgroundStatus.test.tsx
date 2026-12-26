import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { Job } from "../types";
import { BackgroundStatus } from "./BackgroundStatus";

afterEach(cleanup);

const download = { text: "Downloading Local AI…", percent: 37, keepRunning: true };

it("shows the percent and the warning, and opens the download", () => {
  const open = vi.fn();
  render(<BackgroundStatus download={download} onOpenDownload={open} jobs={[]} onOpenJob={vi.fn()} />);
  expect(screen.getByText("37% · Don’t quit Parello")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Downloading Local AI…/ }));
  expect(open).toHaveBeenCalled();
});

it("shows only the text when there is no percent and nothing to warn about", () => {
  render(<BackgroundStatus download={{ text: "Cancelling…", percent: null, keepRunning: false }}
    onOpenDownload={vi.fn()} jobs={[]} onOpenJob={vi.fn()} />);
  expect(screen.getByRole("button").textContent).toBe("Cancelling…");
});

it("renders nothing without work", () => {
  const { container } = render(<BackgroundStatus download={null} onOpenDownload={vi.fn()} jobs={[]} onOpenJob={vi.fn()} />);
  expect(container.innerHTML).toBe("");
});

it("lists brief jobs under the download in one container", () => {
  const job = { id: "j", title: "Planning", filename: "planning.wav" } as Job;
  const { container } = render(<BackgroundStatus download={download} onOpenDownload={vi.fn()} jobs={[job]} onOpenJob={vi.fn()} />);
  const rows = container.querySelectorAll(".bg-status > button");
  expect(container.children).toHaveLength(1);
  expect(rows).toHaveLength(2);
  expect(rows[1].textContent).toBe("Writing briefPlanning");
});
