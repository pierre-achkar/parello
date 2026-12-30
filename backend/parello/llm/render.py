"""Renders a brief record as Markdown, with a fixed section order, headings
and table shape.

Kept separate from `brief.py`: that module is "what the fields are and where
they come from", this one is "how they get typeset". A different template
later is a new render function, not a change to generation.
"""

from __future__ import annotations

from typing import Any


def _bullets(items: list[str]) -> str:
    return "\n".join(f"- {item}" for item in items) if items else "- "


def _table(rows: list[list[str]], header: list[str], empty_note: str = "") -> str:
    lines = ["| " + " | ".join(header) + " |", "|" + "|".join(["---"] * len(header)) + "|"]
    if not rows:
        table = "\n".join(lines)
        return f"{table}\n\n{empty_note}" if empty_note else table
    lines += ["| " + " | ".join(cells) + " |" for cells in rows]
    return "\n".join(lines)


def render_markdown(brief: dict[str, Any]) -> str:
    m = brief["meeting"]
    parts: list[str] = ["# Meeting Protocol", ""]

    # 1. Meeting Information
    parts += [
        "## 1. Meeting Information", "",
        "| Field | Details |", "|---|---|",
        f"| **Meeting** | {m['title']} |",
        *([f"| **Date** | {m['date']} |", f"| **Time** | {m['time']} |"] if m["date"] else []),
        f"| **Location / Call** | {m.get('location') or ''} |",
        f"| **Purpose** | {m.get('purpose') or ''} |",
        f"| **Participants** | {', '.join(m['participants']) if m['participants'] else ''} |",
        f"| **Absent / Optional** | {', '.join(m.get('absent') or [])} |",
        "", "---", "",
    ]

    # 2. Executive Summary
    parts += ["## 2. Executive Summary", "", _bullets(brief["summary"]), "", "---", ""]

    # 3. Topics Discussed
    parts += ["## 3. Topics Discussed", ""]
    if not brief["topics"]:
        parts += ["*No distinct topics were identified.*", ""]
    for i, topic in enumerate(brief["topics"], start=1):
        parts += [
            f"### 3.{i} {topic['title']}", "",
            "**Context / Discussion**", "",
            _bullets(topic["discussion"]), "",
            "**Outcome**", "",
            _bullets(topic["outcome"]) if topic["outcome"] else "- ", "",
        ]
    parts += ["---", ""]

    # 4. Decisions
    parts += ["## 4. Decisions", ""]
    rows = [[d["id"], d["decision"], d["rationale"], d["status"]] for d in brief["decisions"]]
    parts += [_table(rows, ["ID", "Decision", "Rationale / Context", "Status"],
                      "**None.**"), "", "---", ""]

    # 5. Action Items
    parts += ["## 5. Action Items", ""]
    rows = [[a["id"], a["action"], a["owner"] or "", a["due_date"] or "", a["status"]]
            for a in brief["actions"]]
    parts += [_table(rows, ["ID", "Action", "Owner", "Due Date", "Status"]), ""]
    if brief["actions"]:
        parts += ["Each action item should have one clear owner and, where possible, a due date.", ""]
    parts += ["---", ""]

    # 6. Open Questions / Risks
    parts += ["## 6. Open Questions / Risks", ""]
    rows = [[r["id"], r["question"], r["owner"] or "", r["follow_up"] or ""] for r in brief["risks"]]
    parts += [_table(rows, ["ID", "Open Question / Risk", "Owner", "Follow-up"],
                      "**None.**"), "", "---", ""]

    # 7. Next Steps
    parts += ["## 7. Next Steps", "", _bullets(brief["next_steps"]), "", "---", ""]

    # 8. Next Meeting
    nm = brief["next_meeting"]
    parts += [
        "## 8. Next Meeting", "",
        f"- **Date:** {nm['date'] or 'TBD'}",
        f"- **Purpose:** {nm['purpose'] or ''}",
        "- **Expected inputs / deliverables:**",
    ]
    parts += [f"  - {item}" for item in nm["expected_inputs"]] if nm["expected_inputs"] else ["  - "]
    parts += ["", "---", ""]

    # 9. References
    parts += ["## 9. References", "", _bullets(brief["references"]), ""]

    return "\n".join(parts)


def render_sections_markdown(brief: dict[str, Any]) -> str:
    """The generic template record (`brief/sections-v1`): name, meeting info, one bullet list per section."""
    m = brief["meeting"]
    parts = [
        f"# {brief['template']['name']}", "",
        "| Field | Details |", "|---|---|",
        f"| **Meeting** | {m['title']} |",
        *([f"| **Date** | {m['date']} |", f"| **Time** | {m['time']} |"] if m["date"] else []),
        f"| **Participants** | {', '.join(m['participants'])} |",
        "",
    ]
    for section in brief["sections"]:
        parts += [f"## {section['title']}", "",
                  "\n".join(f"- {i}" for i in section["items"]) or "*Nothing reported.*", ""]
    return "\n".join(parts)
