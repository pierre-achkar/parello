/** Renders a generated meeting brief, in the same section order as
 *  `backend/parello/llm/render.py`'s Markdown -- this is that template
 *  read back as HTML instead of text, not a second design. */

import type { Brief } from "../types";

const Bullets = ({ items }: { items: string[] }) =>
  items.length ? (
    <ul className="brief-list">{items.map((t, i) => <li key={i}>{t}</li>)}</ul>
  ) : (
    <p className="brief-empty">—</p>
  );

function InfoTable({ meeting }: { meeting: Brief["meeting"] }) {
  const rows: [string, string][] = [
    ["Meeting", meeting.title],
    ["Date", meeting.date],
    ["Time", meeting.time],
    ["Location / Call", meeting.location || "—"],
    ["Purpose", meeting.purpose || "—"],
    ["Participants", meeting.participants.length ? meeting.participants.join(", ") : "—"],
    ["Absent / Optional", meeting.absent.length ? meeting.absent.join(", ") : "—"],
  ];
  return (
    <table className="brief-table">
      <tbody>
        {rows.map(([label, value]) => (
          <tr key={label}><th>{label}</th><td>{value}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function DataTable({ head, rows, empty }: {
  head: string[];
  rows: (string | null)[][];
  empty: string;
}) {
  if (!rows.length) return <p className="brief-empty">{empty}</p>;
  return (
    <table className="brief-table">
      <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>
        {rows.map((cells, i) => (
          <tr key={i}>{cells.map((c, j) => <td key={j}>{c || "—"}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

function Footer({ brief }: { brief: Brief }) {
  return (
    <div className="brief-footer">
      Generated {new Date(brief.generated_at).toLocaleString()} ·{" "}
      Local
      {brief.model ? ` · ${brief.model}` : ""}
    </div>
  );
}

/** `brief/sections-v1`: meeting info, then each template section as a bullet list. */
function SectionsBrief({ brief }: { brief: Brief }) {
  const m = brief.meeting;
  const rows: [string, string][] = [
    ["Meeting", m.title], ["Date", m.date], ["Time", m.time],
    ["Participants", m.participants.length ? m.participants.join(", ") : "—"],
  ];
  return (
    <div className="brief">
      <section className="brief-section">
        <h3>{brief.template?.name}</h3>
        <table className="brief-table">
          <tbody>{rows.map(([l, v]) => <tr key={l}><th>{l}</th><td>{v}</td></tr>)}</tbody>
        </table>
      </section>
      {(brief.sections ?? []).map((s, i) => (
        <section className="brief-section" key={i}>
          <h3>{s.title}</h3>
          <Bullets items={s.items} />
        </section>
      ))}
      <Footer brief={brief} />
    </div>
  );
}

export function BriefPanel({ brief }: { brief: Brief }) {
  if (brief.schema === "brief/sections-v1") return <SectionsBrief brief={brief} />;
  return (
    <div className="brief">
      <section className="brief-section">
        <h3>1. Meeting Information</h3>
        <InfoTable meeting={brief.meeting} />
      </section>

      <section className="brief-section">
        <h3>2. Executive Summary</h3>
        <Bullets items={brief.summary} />
      </section>

      <section className="brief-section">
        <h3>3. Topics Discussed</h3>
        {brief.topics.length === 0 && <p className="brief-empty">No distinct topics were identified.</p>}
        {brief.topics.map((topic, i) => (
          <div className="brief-topic" key={i}>
            <h4>3.{i + 1} {topic.title}</h4>
            <div className="brief-label">Context / Discussion</div>
            <Bullets items={topic.discussion} />
            <div className="brief-label">Outcome</div>
            <Bullets items={topic.outcome} />
          </div>
        ))}
      </section>

      <section className="brief-section">
        <h3>4. Decisions</h3>
        <DataTable
          head={["ID", "Decision", "Rationale / Context", "Status"]}
          rows={brief.decisions.map((d) => [d.id, d.decision, d.rationale, d.status])}
          empty="None."
        />
      </section>

      <section className="brief-section">
        <h3>5. Action Items</h3>
        <DataTable
          head={["ID", "Action", "Owner", "Due Date", "Status"]}
          rows={brief.actions.map((a) => [a.id, a.action, a.owner, a.due_date, a.status])}
          empty="No action items."
        />
      </section>

      <section className="brief-section">
        <h3>6. Open Questions / Risks</h3>
        <DataTable
          head={["ID", "Open Question / Risk", "Owner", "Follow-up"]}
          rows={brief.risks.map((r) => [r.id, r.question, r.owner, r.follow_up])}
          empty="None."
        />
      </section>

      <section className="brief-section">
        <h3>7. Next Steps</h3>
        <Bullets items={brief.next_steps} />
      </section>

      <section className="brief-section">
        <h3>8. Next Meeting</h3>
        <table className="brief-table">
          <tbody>
            <tr><th>Date</th><td>{brief.next_meeting.date || "TBD"}</td></tr>
            <tr><th>Purpose</th><td>{brief.next_meeting.purpose || "—"}</td></tr>
          </tbody>
        </table>
        {brief.next_meeting.expected_inputs.length > 0 && (
          <>
            <div className="brief-label">Expected inputs / deliverables</div>
            <Bullets items={brief.next_meeting.expected_inputs} />
          </>
        )}
      </section>

      <section className="brief-section">
        <h3>9. References</h3>
        <Bullets items={brief.references} />
      </section>

      <Footer brief={brief} />
    </div>
  );
}
