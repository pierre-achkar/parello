"""Renders a brief record as Markdown, with a fixed section order, headings
and table shape.

Kept separate from `brief.py`: that module is "what the fields are and where
they come from", this one is "how they get typeset". A different template
later is a new render function, not a change to generation.
"""

from __future__ import annotations

from typing import Any


NOTHING = "*Nothing noted.*"   # the page's words for an empty part


def _bullets(items: list[str]) -> str:
    return "\n".join(f"- {item}" for item in items) or NOTHING


def _table(rows: list[list[str]], header: list[str]) -> str:
    if not rows:
        return NOTHING
    lines = ["| " + " | ".join(header) + " |", "|" + "|".join(["---"] * len(header)) + "|"]
    lines += ["| " + " | ".join(cells) + " |" for cells in rows]
    return "\n".join(lines)


def _meeting(m: dict[str, Any]) -> str:
    """What is known about the meeting, one row each."""
    known = {"Meeting": m["title"], "Date": m["date"], "Time": m["time"],
             "Location / Call": m.get("location"), "Purpose": m.get("purpose"),
             "Participants": ", ".join(m["participants"]),
             "Absent / Optional": ", ".join(m.get("absent") or [])}
    return _table([[f"**{name}**", value] for name, value in known.items() if value], ["Field", "Details"])


def render_markdown(brief: dict[str, Any]) -> str:
    parts: list[str] = ["# Meeting Protocol", ""]

    # 1. Meeting Information
    parts += ["## 1. Meeting Information", "", _meeting(brief["meeting"]), "", "---", ""]

    # 2. Executive Summary
    parts += ["## 2. Executive Summary", "", _bullets(brief["summary"]), "", "---", ""]

    # 3. Topics Discussed
    parts += ["## 3. Topics Discussed", ""]
    if not brief["topics"]:
        parts += [NOTHING, ""]
    for i, topic in enumerate(brief["topics"], start=1):
        parts += [
            f"### 3.{i} {topic['title']}", "",
            "**Context / Discussion**", "",
            _bullets(topic["discussion"]), "",
        ]
        if topic["outcome"]:
            parts += ["**Outcome**", "", _bullets(topic["outcome"]), ""]
    parts += ["---", ""]

    # 4. Decisions
    parts += ["## 4. Decisions", ""]
    rows = [[d["id"], d["decision"], d["rationale"], d["status"]] for d in brief["decisions"]]
    parts += [_table(rows, ["ID", "Decision", "Rationale / Context", "Status"]), "", "---", ""]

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
    parts += [_table(rows, ["ID", "Open Question / Risk", "Owner", "Follow-up"]), "", "---", ""]

    # 7. Next Steps
    parts += ["## 7. Next Steps", "", _bullets(brief["next_steps"]), "", "---", ""]

    # 8. Next Meeting
    nm = brief["next_meeting"]
    lines = [f"- **{name}:** {nm[name.lower()]}" for name in ("Date", "Purpose") if nm[name.lower()]]
    if nm["expected_inputs"]:
        lines += ["- **Expected inputs / deliverables:**", *(f"  - {item}" for item in nm["expected_inputs"])]
    parts += ["## 8. Next Meeting", "", "\n".join(lines) or NOTHING, "", "---", ""]

    # 9. References
    parts += ["## 9. References", "", _bullets(brief["references"]), ""]

    return "\n".join(parts)


def render_sections_markdown(brief: dict[str, Any]) -> str:
    """The generic template record (`brief/sections-v1`): name, meeting info, one bullet list per section."""
    parts = [f"# {brief['template']['name']}", "", _meeting(brief["meeting"]), ""]
    for section in brief["sections"]:
        parts += [f"## {section['title']}", "", _bullets(section["items"]), ""]
    return "\n".join(parts)
