/** A generated brief as a document. Both record shapes end up in the same parts:
 *  a lead paragraph, lists of lines, and tasks that can be ticked. */

import type { ReactNode } from "react";

import { durationLabel, recency } from "../format";
import type { Brief, BriefTask } from "../types";
import { speakerClass } from "../views/reader/SpeakerChips";

interface Props {
  brief: Brief;
  speakerSlots: ReadonlyMap<string, number>;
  /** Length of the recording in seconds. */
  duration: number | null;
  /** Nobody knows when an imported file was recorded; older briefs name the day of the import. */
  imported?: boolean;
  /** Left out while the brief is being rewritten: then nothing can be ticked. */
  onTick?: (key: string, done: boolean) => void;
}

const Tick = ({ size, width }: { size: number; width: number }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
);

const Nothing = () => <p className="brief-empty">Nothing noted.</p>;

function Section({ title, count, children }: { title: string; count?: ReactNode; children: ReactNode }) {
  return (
    <section className="bf-sec">
      <h3 className="bf-h">{title}{count ? <>{" "}<span className="bf-count">{count}</span></> : null}</h3>
      {children}
    </section>
  );
}

const Lead = ({ title, lines }: { title: string; lines: string[] }) => (
  <Section title={title}>{lines.length ? <p className="bf-lead">{lines.join(" ")}</p> : <Nothing />}</Section>
);

/** One line, with smaller lines of detail below it. */
interface Line { text: ReactNode; notes?: (string | null | false)[] }

const Lines = ({ title, lines, uncounted }: { title: string; lines: Line[]; uncounted?: boolean }) => (
  <Section title={title} count={!uncounted && lines.length}>
    {lines.length ? (
      <ul className="bf-decisions">
        {lines.map(({ text, notes = [] }, i) => (
          <li key={i}>
            {/* A tick reads as "done": only a decision is. The others get a dot. */}
            <span className="bf-ico">{title === "Decisions" && <Tick size={12} width={3} />}</span>
            <span>
              {text}
              {notes.filter(Boolean).map((note, n) => <span key={n} className="bf-note">{note}</span>)}
            </span>
          </li>
        ))}
      </ul>
    ) : <Nothing />}
  </Section>
);

export function BriefPanel({ brief, speakerSlots, duration, imported, onTick }: Props) {
  const { meeting } = brief;
  const length = duration && durationLabel(Math.round(duration)).replace(" sec", " s");
  const done = new Set(brief.done);
  const written = new Date(brief.generated_at);
  const writtenToday = recency(written.getTime()) === "today";

  // Someone renamed since then has no colour of their own.
  const person = (name: string, key?: string) => (
    <span key={key} className={`bf-person ${speakerSlots.has(name) ? speakerClass(speakerSlots.get(name)) : "is-unknown"}`}>
      <i aria-hidden="true" />{name}
    </span>
  );

  const tasks = (title: string, group: string, list: BriefTask[]) => {
    const ticked = list.filter((_task, i) => done.has(`${group}:${i}`)).length;
    return (
      <Section key={group} title={title} count={ticked ? `${ticked} / ${list.length}` : list.length}>
        {list.length ? (
          <ul className="bf-tasks">
            {list.map((task, i) => {
              const key = `${group}:${i}`;
              const checked = done.has(key);
              const soon = writtenToday && !checked && /^(today|heute)$/i.test(task.due ?? "");
              return (
                <li key={key} className={checked ? "is-done" : ""}>
                  <button className="bf-box" type="button" role="checkbox" aria-checked={checked} aria-label={`Mark done: ${task.text}`}
                          disabled={!onTick} onClick={() => onTick?.(key, !checked)}>
                    <Tick size={11} width={3.2} />
                  </button>
                  <span className="bf-task">{task.text}</span>
                  {task.owner && person(task.owner)}
                  {task.due && (
                    <span className={`bf-due${soon ? " is-soon" : ""}`}>
                      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></svg>
                      {task.due}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        ) : <Nothing />}
      </Section>
    );
  };

  return (
    <article className="bf-doc">
      <header className="bf-head">
        <div className="bf-eyebrow">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3 1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6L12 3z" /></svg>
          {brief.template?.name ?? "Meeting protocol"}
        </div>
        <dl className="bf-meta">
          {!imported && <div><dt>Date</dt><dd>{meetingDate(meeting.date)}</dd></div>}
          {!imported ? <div><dt>Time</dt><dd>{[meeting.time, length].filter(Boolean).join(" · ")}</dd></div>
            : length && <div><dt>Length</dt><dd>{length}</dd></div>}
          {meeting.participants.length > 0 && (
            <div><dt>Participants</dt><dd className="bf-people">{meeting.participants.map((name) => person(name, name))}</dd></div>
          )}
          {meeting.location && <div className="is-wide"><dt>Location</dt><dd>{meeting.location}</dd></div>}
          {meeting.purpose && <div className="is-wide"><dt>Purpose</dt><dd>{meeting.purpose}</dd></div>}
          {!!meeting.absent?.length && <div className="is-wide"><dt>Absent</dt><dd>{meeting.absent.join(", ")}</dd></div>}
        </dl>
      </header>
      {brief.schema === "brief/sections-v1"
        ? (brief.sections ?? []).map((section, i) => section.tasks ? tasks(section.title, `${i}`, section.tasks)
          : i === 0 ? <Lead key={i} title={section.title} lines={section.items} />
          : <Lines key={i} title={section.title} lines={section.items.map((text) => ({ text }))} />)
        : <Protocol brief={brief} actions={tasks("Action items", "actions",
            brief.actions.map((action) => ({ text: action.action, owner: action.owner, due: action.due_date })))} />}
      <footer className="bf-foot">
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
        <span>
          Written on this Mac{brief.model && ` with ${brief.model}`} · {written.toLocaleString("en-GB", {
            day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
        </span>
      </footer>
      <p className="bf-ai">AI-generated and can contain mistakes. Check important details against the transcript.</p>
    </article>
  );
}

/** The built-in Meeting protocol. After the first three, a part is shown only when it has content. */
function Protocol({ brief, actions }: { brief: Brief; actions: ReactNode }) {
  const next = brief.next_meeting;
  const more: { title: string; lines: Line[]; uncounted?: boolean }[] = [
    { title: "Topics", lines: brief.topics.map((topic) => ({ text: <b>{topic.title}</b>, notes: [
      topic.discussion.join(" "), topic.outcome.length > 0 && `Outcome: ${topic.outcome.join(" ")}`] })) },
    { title: "Open questions and risks", lines: brief.risks.map((risk) => ({ text: risk.question, notes: [
      risk.owner && `Owner: ${risk.owner}`, risk.follow_up && `Follow-up: ${risk.follow_up}`] })) },
    { title: "Next steps", lines: brief.next_steps.map((text) => ({ text })) },
    { title: "Next meeting", uncounted: true, lines: [
      next.date && `Date: ${next.date}`, next.purpose && `Purpose: ${next.purpose}`,
      next.expected_inputs.length > 0 && `Expected inputs: ${next.expected_inputs.join(", ")}`,
    ].filter(Boolean).map((text) => ({ text })) },
    { title: "References", lines: brief.references.map((text) => ({ text })) },
  ];
  return (
    <>
      <Lead title="Summary" lines={brief.summary} />
      <Lines title="Decisions" lines={brief.decisions.map((decision) => ({ text: decision.decision, notes: [
        [decision.status === "Tentative" && "Tentative", decision.rationale].filter(Boolean).join(" · ")] }))} />
      {actions}
      {more.filter((part) => part.lines.length > 0).map((part) => <Lines key={part.title} {...part} />)}
    </>
  );
}

/** "Sun, 20 Dec 2026" from "2026-12-20". */
function meetingDate(date: string): string {
  const day = new Date(`${date}T12:00:00`);
  return Number.isNaN(day.getTime()) ? date
    : day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}
