"""Brief templates: built-ins in code, custom ones persisted as local JSON.

A template is `{id, name, prompt}`; the prompt's `##` headings are the brief's
sections (see `sections_from_prompt`). Built-ins can be edited: the edit is
stored as an override and dropped again when it equals the default.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import uuid
from pathlib import Path
from typing import Any, Optional

log = logging.getLogger(__name__)

PROTOCOL_ID = "protocol"
MAX_NAME, MAX_SECTIONS, MAX_PROMPT = 60, 12, 4000
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.+)$", re.M)


def prompt_from_sections(sections: list) -> str:
    # "Use only what was said" is a fixed rule in the system prompt, not template text.
    return "\n\n".join(f"## {s['title']}\n{s.get('instruction', '')}" for s in sections)


def sections_from_prompt(prompt: str) -> tuple[str, list[dict]]:
    """`(preamble, sections)`: every heading line starts a section whose
    instruction is the text under it. No headings: one "Brief" section."""
    found = list(_HEADING.finditer(prompt))
    if not found:
        return "", [{"title": "Brief", "instruction": prompt.strip()}]
    ends = [m.start() for m in found[1:]] + [len(prompt)]
    return prompt[:found[0].start()].strip(), [
        {"title": m.group(1).strip(), "instruction": prompt[m.end():end].strip()}
        for m, end in zip(found, ends)]


def _t(id: str, name: str, *sections: tuple[str, str]) -> dict:
    return {"id": id, "name": name, "builtin": True,
            "prompt": prompt_from_sections([{"title": t, "instruction": i} for t, i in sections])}


BUILTINS: tuple[dict, ...] = (
    _t(PROTOCOL_ID, "Meeting protocol",
       ("Summary", "Summarize what the meeting was about and its outcome."),
       ("Decisions", "List decisions the speakers made."),
       ("Action items", "List agreed actions with owners and due dates when stated."),
       ("Topics", "The topics that were discussed, each with its outcome."),
       ("Open questions and risks", "Questions that were left open, and risks that were raised."),
       ("Next steps", "What happens next, and who does it if a speaker said so."),
       ("Next meeting", "Its date, its purpose and what to bring, if a speaker said so."),
       ("References", "Documents, tickets or links that were named.")),
    _t("short-summary", "Short summary",
       ("Summary", "Two to four sentences on what the meeting was about and its outcome."),
       ("Key points", "The most important points that were made."),
       ("Next steps", "What happens next, and who does it if a speaker said so.")),
    _t("one-on-one", "1:1",
       ("Updates", "Progress and news each person shared."),
       ("Feedback", "Feedback given by either person."),
       ("Concerns", "Worries, blockers or open issues that were raised."),
       ("Agreed actions", "Actions agreed on, each with the owner's name if a speaker took it on.")),
    _t("stand-up", "Stand-up",
       ("Done", "What each person said they finished, one item per person, starting with their name."),
       ("Planned", "What each person said they will do next, starting with their name."),
       ("Blockers", "What blocks each person, starting with their name.")),
    _t("interview", "Interview / customer call",
       ("Background", "Who the other person is and their context, as they described it."),
       ("Needs and pain points", "Needs, problems and goals the other person expressed."),
       ("Quotes worth keeping", "Verbatim quotes only, copied exactly from the transcript."),
       ("Follow-ups", "Follow-up questions or actions that were agreed.")),
    _t("lecture", "Lecture notes",
       ("Main ideas", "The central ideas the lecturer presented."),
       ("Definitions", "Terms that were defined, with their definitions."),
       ("Examples", "Examples used to illustrate the ideas."),
       ("Questions raised", "Questions asked by the audience or left open.")),
)
BUILTIN_IDS = {b["id"] for b in BUILTINS}
# What the protocol listed until 0.1.2. Stored with this text, it was only renamed.
_OLD_PROTOCOL = prompt_from_sections(sections_from_prompt(BUILTINS[0]["prompt"])[1][:3])


class TemplateNotFound(LookupError):
    pass


class TemplatePersistenceError(RuntimeError):
    pass


def validate(name: Any, prompt: Any) -> tuple[str, str]:
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= MAX_NAME:
        raise ValueError(f"Template name must be 1-{MAX_NAME} characters.")
    if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= MAX_PROMPT:
        raise ValueError(f"The prompt must be 1-{MAX_PROMPT} characters.")
    if len(_HEADING.findall(prompt)) > MAX_SECTIONS:
        raise ValueError(f"A template can have at most {MAX_SECTIONS} sections.")
    return name.strip(), prompt.strip()


class BriefTemplateStore:
    def __init__(self, path: Optional[Path]) -> None:
        self.path = Path(path) if path is not None else None
        self._lock = threading.Lock()
        self._custom, self._overrides = self._load()

    def _load(self) -> tuple[list[dict], dict[str, dict]]:
        if self.path is None or not self.path.is_file():
            return [], {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable brief templates (%s).", exc)
            return [], {}
        if not isinstance(raw, dict):
            return [], {}

        def clean(item: Any) -> Optional[tuple[str, str]]:
            try:
                prompt = item.get("prompt")
                if prompt is None:  # version 1: section templates
                    prompt = prompt_from_sections(
                        [{"title": s["title"], "instruction": s.get("instruction", "")} for s in item["sections"]])
                return validate(item.get("name"), prompt)
            except (ValueError, AttributeError, KeyError, TypeError):
                return None

        custom = []
        for item in raw.get("templates", []):
            ok = clean(item)
            if ok and isinstance(item.get("id"), str) and item["id"] not in BUILTIN_IDS:
                custom.append({"id": item["id"], "name": ok[0], "prompt": ok[1]})
        overrides = {}
        saved = raw.get("builtin_overrides")
        for bid, item in (saved.items() if isinstance(saved, dict) else ()):
            ok = clean(item)
            if ok and bid in BUILTIN_IDS:
                renamed = bid == PROTOCOL_ID and ok[1] == _OLD_PROTOCOL
                overrides[bid] = {"name": ok[0], "prompt": BUILTINS[0]["prompt"] if renamed else ok[1]}
        return custom, overrides

    def _save(self, custom: list[dict], overrides: dict[str, dict]) -> None:
        if self.path is None:
            return
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp.write_text(json.dumps({"version": 2, "templates": custom, "builtin_overrides": overrides},
                                      indent=2), encoding="utf-8")
            tmp.chmod(0o600)
            tmp.replace(self.path)
        except OSError as exc:
            log.warning("Could not save brief templates: %s", exc)
            tmp.unlink(missing_ok=True)
            raise TemplatePersistenceError("Could not save this template. Please try again.") from exc

    def list(self) -> list[dict]:
        with self._lock:
            built = [{**b, "name": o["name"], "prompt": o["prompt"], "default_name": b["name"],
                      "default_prompt": b["prompt"], "edited": True} if (o := self._overrides.get(b["id"]))
                     else {**b, "default_name": b["name"], "default_prompt": b["prompt"], "edited": False}
                     for b in BUILTINS]
            return built + [{**c, "builtin": False} for c in self._custom]

    def get(self, template_id: str) -> dict:
        for t in self.list():
            if t["id"] == template_id:
                return t
        raise TemplateNotFound("No such template.")

    def add(self, name: str, prompt: str) -> dict:
        name, prompt = validate(name, prompt)
        entry = {"id": uuid.uuid4().hex, "name": name, "prompt": prompt}
        with self._lock:
            self._save([*self._custom, entry], self._overrides)
            self._custom = [*self._custom, entry]
        return {**entry, "builtin": False}

    def update(self, template_id: str, name: str, prompt: str) -> dict:
        name, prompt = validate(name, prompt)
        with self._lock:
            if template_id in BUILTIN_IDS:
                default = next(b for b in BUILTINS if b["id"] == template_id)
                overrides = {k: v for k, v in self._overrides.items() if k != template_id}
                if (name, prompt) != (default["name"], default["prompt"]):
                    overrides[template_id] = {"name": name, "prompt": prompt}
                self._save(self._custom, overrides)
                self._overrides = overrides
            else:
                if not any(c["id"] == template_id for c in self._custom):
                    raise TemplateNotFound("No such template.")
                entry = {"id": template_id, "name": name, "prompt": prompt}
                nxt = [entry if c["id"] == template_id else c for c in self._custom]
                self._save(nxt, self._overrides)
                self._custom = nxt
        return self.get(template_id)

    def remove(self, template_id: str) -> None:
        if template_id in BUILTIN_IDS:
            raise ValueError("Built-in templates cannot be deleted.")
        with self._lock:
            if not any(c["id"] == template_id for c in self._custom):
                raise TemplateNotFound("No such template.")
            nxt = [c for c in self._custom if c["id"] != template_id]
            self._save(nxt, self._overrides)
            self._custom = nxt
