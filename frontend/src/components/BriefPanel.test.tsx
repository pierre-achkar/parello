import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { Brief } from "../types";
import { BriefPanel } from "./BriefPanel";

afterEach(cleanup);

const slots = new Map([["Ann", 0], ["Bob", 1]]);
const base: Brief = {
  schema: "brief/sections-v1", template: { id: "t", name: "Weekly" }, generated_at: "2026-11-13T10:05:00", model: "test-model",
  meeting: { title: "Call", date: "2026-11-13", time: "10:00", participants: ["Ann", "Old name"], diarized: true, location: null, purpose: null, absent: [] },
  sections: [
    { title: "Overview", items: ["First line.", "Second line."] },
    { title: "Action items", items: ["Send the plan (Ann, Friday)", "Book"], tasks: [
      { text: "Send the plan", owner: "Ann", due: "Friday" }, { text: "Book", owner: null, due: null }] },
    { title: "Blockers", items: [] },
  ],
  summary: [], topics: [], decisions: [], actions: [], risks: [], next_steps: [],
  next_meeting: { date: null, purpose: null, expected_inputs: [] }, references: [],
};
const protocol: Brief = { ...base, schema: "brief/v1", template: undefined, sections: undefined, summary: ["Short."],
  actions: [{ id: "A1", action: "Call Lena", owner: "Bob", due_date: "Today", status: "Open" }] };

function show(brief: Brief, duration: number | null = 90) {
  const onTick = vi.fn();
  const view = render(<BriefPanel brief={brief} speakerSlots={slots} duration={duration} onTick={onTick} />);
  return { onTick, user: userEvent.setup(), view };
}
const section = (name: RegExp) => screen.getByRole("heading", { name }).closest("section")!;

it("shows tasks with owner and date, and ticks one", async () => {
  const { user, onTick } = show(base);
  const row = screen.getByText("Send the plan").closest("li")!;
  expect(within(row).getByText("Ann").className).toContain("slot-0");
  expect(within(row).getByText("Friday").className).toBe("bf-due");
  await user.click(screen.getByRole("checkbox", { name: "Mark done: Send the plan" }));
  expect(onTick).toHaveBeenCalledWith("1:0", true);
});

it("counts ticked tasks and unticks one", async () => {
  const { user, onTick } = show({ ...base, done: ["1:1"] });
  expect(section(/Action items/).querySelector(".bf-count")?.textContent).toBe("1 / 2");
  const box = screen.getByRole("checkbox", { name: "Mark done: Book" });
  expect(box.getAttribute("aria-checked")).toBe("true");
  await user.click(box);
  expect(onTick).toHaveBeenCalledWith("1:1", false);
});

it("shows an older brief without tasks as plain lines", () => {
  show({ ...base, sections: [{ title: "Summary", items: ["Old summary"] }, { title: "Action items", items: ["Old action line"] }] });
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText("Old action line")).toBeTruthy();
});

it("joins the first section, and says so when a section is empty", () => {
  show(base);
  expect(screen.getByText("First line. Second line.").className).toBe("bf-lead");
  expect(section(/Blockers/).textContent).toBe("BlockersNothing noted.");
});

it("heads the brief with template, date, time, length and participants", () => {
  show({ ...base, meeting: { ...base.meeting, location: "Room 4", purpose: "Plan the year", absent: ["Cem"] } });
  const head = document.querySelector(".bf-head")!;
  for (const text of ["Weekly", "Fri, 13 Nov 2026", "10:00 · 1 min 30 s", "Room 4", "Plan the year", "Cem"]) {
    expect(head.textContent).toContain(text);
  }
  expect(screen.getByText("Old name").className).toContain("is-unknown");   // not another speaker's colour
  expect(document.querySelector(".bf-foot")?.textContent).toBe("Written on this Mac with test-model · 13 Nov 2026, 10:05");
});

it("leaves out the length when it is not known", () => {
  show(base, null);
  expect(screen.getByText("10:00")).toBeTruthy();
});

it("shows only the length of an imported file, whose day nobody knows", () => {
  render(<BriefPanel brief={base} speakerSlots={slots} duration={90} imported />);
  const head = document.querySelector(".bf-meta")!.textContent;
  expect(head).toContain("Length1 min 30 s");
  expect(head).not.toMatch(/Date|Time|2026|10:00/);
});

it("ticks protocol actions by their own key, and shows further parts only with content", async () => {
  const { user, onTick, view } = show(protocol);
  await user.click(screen.getByRole("checkbox", { name: "Mark done: Call Lena" }));
  expect(onTick).toHaveBeenCalledWith("actions:0", true);
  expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Summary", "Decisions", "Action items 1"]);

  view.rerender(<BriefPanel speakerSlots={slots} duration={90} brief={{ ...protocol,
    decisions: [{ id: "D1", decision: "Go.", rationale: "It is cheap.", status: "Tentative" }],
    topics: [{ title: "Money", discussion: ["Too much."], outcome: ["Cut it."] }],
    risks: [{ id: "Q1", question: "Who pays?", owner: "Ann", follow_up: "Ask finance." }],
    next_steps: ["Write it down."], references: ["Budget sheet"],
    next_meeting: { date: "Monday", purpose: "Decide", expected_inputs: ["Numbers", "Quotes"] } }} />);
  expect(section(/Decisions/).textContent).toContain("Go.Tentative · It is cheap.");
  expect(section(/Topics/).textContent).toContain("MoneyToo much.Outcome: Cut it.");
  expect(section(/Open questions and risks/).textContent).toContain("Who pays?Owner: AnnFollow-up: Ask finance.");
  expect(section(/Next steps/).textContent).toContain("Write it down.");
  expect(section(/Next meeting/).textContent).toBe("Next meetingDate: MondayPurpose: DecideExpected inputs: Numbers, Quotes");
  expect(section(/References/).textContent).toContain("Budget sheet");
});

it("stresses today only in a brief written today and until the task is done", () => {
  const today = { ...protocol, generated_at: new Date().toISOString() };
  const { view } = show(protocol);
  const due = () => screen.getByText("Today").className;
  expect(due()).toBe("bf-due");
  view.rerender(<BriefPanel brief={today} speakerSlots={slots} duration={90} />);
  expect(due()).toBe("bf-due is-soon");
  view.rerender(<BriefPanel brief={{ ...today, done: ["actions:0"] }} speakerSlots={slots} duration={90} />);
  expect(due()).toBe("bf-due");
});

it("ticks only the decisions; every other line gets a plain dot", () => {
  show({ ...protocol, decisions: [{ id: "D1", decision: "Ship it", status: "Final", rationale: "" }],
    next_steps: ["Send the plan"] });
  const mark = (name: RegExp) => section(name).querySelector(".bf-ico")!;
  expect(mark(/Decisions/).querySelector("svg")).toBeTruthy();
  expect(mark(/Next steps/).childElementCount).toBe(0);
});
