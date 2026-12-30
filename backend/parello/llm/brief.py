"""Generates a meeting brief from a finished job's transcript.

Two kinds of field, kept deliberately separate:

- **App-derived** -- title, date, time, participants -- come from the job's
  own metadata and the diarized speaker list, never from the model. These
  are ground truth Parello already has; asking an LLM to reconstruct them
  from prose would only add a chance to get them wrong.
- **Model-derived** -- everything that requires understanding the
  discussion: the summary, the topics, the decisions, the actions. The
  model is asked for exactly these fields and nothing else, in one JSON
  object, and every field it returns is defensively coerced rather than
  trusted -- same discipline as `api.stores.prefs.clean()`: a malformed or
  partial response degrades to "field left blank", never a 500.

The transcript is always sent in full. `LLMProvider.complete()` either sends
the whole thing or raises -- there is no silent-truncation path here to
guard against; see `llm/ollama.py` for why that had to be enforced there
specifically.

The output is two files, never a rewrite of the transcript: `<stem>.brief.json`
(this module's structured record, read back into the Reader) and
`<stem>.brief.md` (rendered against the user's own meeting-protocol template,
for handing to someone who was not in the room).
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Optional

from .base import LLMError, LLMProvider, LLMUnfinished

log = logging.getLogger(__name__)

SCHEMA_VERSION = "brief/v1"
SECTIONS_SCHEMA_VERSION = "brief/sections-v1"

LANGUAGE_NAMES = {
    "en": "English", "de": "German", "fr": "French", "es": "Spanish", "it": "Italian",
    "pt": "Portuguese", "nl": "Dutch", "pl": "Polish", "sv": "Swedish", "da": "Danish",
    "tr": "Turkish", "ru": "Russian", "uk": "Ukrainian", "ar": "Arabic", "zh": "Chinese",
    "ja": "Japanese", "ko": "Korean",
}


def language_name(setting: str, transcript_language: Optional[str]) -> str:
    """`brief_language` pref + the transcript's language code -> the name put in the prompt."""
    code = setting if setting != "auto" else transcript_language
    return LANGUAGE_NAMES.get((code or "").lower().split("-")[0], "English")

SYSTEM_PROMPT = """You write a brief of a recording. You are given a diarized \
transcript of a meeting ("Speaker: text" per line) and the list of people \
who spoke. Read the whole transcript before answering.

Respond with ONLY a JSON object, no other text, in exactly this shape:

{
  "location": string or null,
  "purpose": string or null,
  "absent": [string, ...],
  "summary": [string, ...],
  "topics": [{"title": string, "discussion": [string, ...], "outcome": [string, ...]}],
  "decisions": [{"decision": string, "rationale": string, "status": "Final" or "Tentative"}],
  "actions": [{"action": string, "owner": string or null, "due_date": string or null}],
  "risks": [{"question": string, "owner": string or null, "follow_up": string or null}],
  "next_steps": [string, ...],
  "next_meeting": {"date": string or null, "purpose": string or null, "expected_inputs": [string, ...]},
  "references": [string, ...]
}

Rules:
- Write in {language}.
- Only report what is actually in the transcript. Never invent a name, date, \
number or document that is not mentioned.
- Keep every negation. If the transcript says something will not happen or \
was rejected, say so explicitly ("not on Monday", "nicht am Montag"). Never \
turn "not X" into "X".
- A question is not a proposal or a decision. When someone asks "Do we cut \
X?" or "Kürzen wir X?", write that they asked whether to ("asked whether", \
"fragt, ob"), never that they proposed it ("proposed", "schlägt vor"). Report \
the answer as the outcome.
- Do not invent background nobody stated, such as an "original date" or an \
"initial assumption".
- "owner" must be one of the participants' names, exactly as given, or null \
if no one is clearly responsible.
- "status" for a decision is "Tentative" if the transcript treats it as \
provisional or up for revisiting, "Final" otherwise.
- "risks" lists open questions and risks. A question that was asked and not \
answered, or was left open or postponed ("we have not decided yet", "let's \
leave that open"), goes there as its "question", even if a topic also mentions \
it. A question that was answered in the meeting does not.
- If a section has nothing to report (no decisions were made, no risks were \
raised, nothing is known about the next meeting), return an empty list or \
null for it rather than inventing content.
- "references" is for documents, tickets or links explicitly named in the \
conversation -- leave it empty rather than guessing.
"""

def _obj(**props: dict) -> dict:
    return {"type": "object", "properties": props, "required": list(props),
            "additionalProperties": False}


_STR_LIST = {"type": "array", "items": {"type": "string"}}
_NULL_STR = {"type": ["string", "null"]}

# Mirrors SYSTEM_PROMPT's shape exactly; constrains decoding where supported.
PROTOCOL_SCHEMA = _obj(
    location=_NULL_STR, purpose=_NULL_STR, absent=_STR_LIST, summary=_STR_LIST,
    topics={"type": "array", "items": _obj(title={"type": "string"}, discussion=_STR_LIST, outcome=_STR_LIST)},
    decisions={"type": "array", "items": _obj(decision={"type": "string"}, rationale={"type": "string"},
                                               status={"type": "string", "enum": ["Final", "Tentative"]})},
    actions={"type": "array", "items": _obj(action={"type": "string"}, owner=_NULL_STR, due_date=_NULL_STR)},
    risks={"type": "array", "items": _obj(question={"type": "string"}, owner=_NULL_STR, follow_up=_NULL_STR)},
    next_steps=_STR_LIST,
    next_meeting=_obj(date=_NULL_STR, purpose=_NULL_STR, expected_inputs=_STR_LIST),
    references=_STR_LIST,
)

# Section titles (casefolded) for which the model gives owner and date separately.
# Empty on purpose: asked that way, gemma4:e4b and qwen3.5:4b turned a suggestion nobody
# answered into an agreed task far more often than with plain lines, and prompt wording
# did not cure it. Only protocol briefs ask for owner and date.
TASK_TITLES: set[str] = set()
_TASK_LIST = {"type": "array", "items": _obj(task={"type": "string"}, owner=_NULL_STR, due=_NULL_STR)}
_TASK_HINT = ("Each entry is an object with task, owner and due. "
              "Use null unless the owner or the date was said.")

_LLM_LIST_FIELDS = ("summary", "next_steps", "references", "absent")


def _text(value: Any) -> Optional[str]:
    """An optional field's text, or None for blank. Small models also write the word "null" where
    null was asked for. Not for lines of a list: "Null" is German for zero."""
    text = value.strip() if isinstance(value, str) else ""
    return text if text and text.casefold() != "null" else None


def _clean_str_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(v.strip() for v in value if isinstance(v, str) and v.strip()))   # each line once


def _names(schema: dict) -> set[str]:
    """The names of all fields of an object, and of the objects inside it."""
    props = schema.get("properties", {})
    return set(props).union(*(_names(p.get("items", p)) for p in props.values()))


_FIELD_NAMES = _names(PROTOCOL_SCHEMA)


def _protocol_lines(value: Any) -> list[str]:
    """qwen3.5:2b often writes a list as one text, cannot close it and goes on with the names of
    the fields: "topics", "decisions", ... Such a line says nothing."""
    return [line for line in _clean_str_list(value) if line.casefold() not in _FIELD_NAMES]


def _clean_owner(value: Any, known: list[str]) -> Optional[str]:
    """An owner the model names must be a real speaker -- same rule the
    quality spike validated by hand. Unknown names are dropped rather than
    surfaced, so a brief never asserts a task belongs to someone who was
    never in the room."""
    value = _text(value)
    if value is None:
        return None
    if not known:            # no diarization ran; nothing to check against
        return value
    return value if value in known else None


def _clean_topics(raw: Any) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        title = item.get("title")
        if not isinstance(title, str) or not title.strip():
            continue
        out.append({
            "title": title.strip(),
            "discussion": _protocol_lines(item.get("discussion")),
            "outcome": _protocol_lines(item.get("outcome")),
        })
    return out


def _clean_decisions(raw: Any, known: list[str]) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out = []
    for i, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            continue
        decision = item.get("decision")
        if not isinstance(decision, str) or not decision.strip():
            continue
        status = item.get("status")
        out.append({
            "id": f"D{i}",
            "decision": decision.strip(),
            "rationale": _text(item.get("rationale")) or "",
            "status": status if status in ("Final", "Tentative") else "Final",
        })
    return out


def _clean_actions(raw: Any, known: list[str]) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out = []
    for i, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            continue
        action = item.get("action")
        if not isinstance(action, str) or not action.strip():
            continue
        out.append({
            "id": f"A{i}",
            "action": action.strip(),
            "owner": _clean_owner(item.get("owner"), known),
            "due_date": _text(item.get("due_date")),
            "status": "Open",
        })
    return out


def _clean_risks(raw: Any, known: list[str]) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out = []
    for i, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            continue
        question = item.get("question")
        if not isinstance(question, str) or not question.strip():
            continue
        out.append({
            "id": f"Q{i}",
            "question": question.strip(),
            "owner": _clean_owner(item.get("owner"), known),
            "follow_up": _text(item.get("follow_up")),
        })
    return out


def _clean_next_meeting(raw: Any) -> dict:
    if not isinstance(raw, dict):
        raw = {}
    return {
        "date": _text(raw.get("date")),
        "purpose": _text(raw.get("purpose")),
        "expected_inputs": _protocol_lines(raw.get("expected_inputs")),
    }


def _coerce_model_fields(raw: dict, known_speakers: list[str]) -> dict:
    """Defensively extract the model's half of the brief. A field that is
    missing, the wrong type, or nonsense collapses to its empty form --
    never an exception, since a malformed response from a 4B local model is
    an expected outcome, not a bug."""
    return {
        "location": _text(raw.get("location")),
        "purpose": _text(raw.get("purpose")),
        "absent": _protocol_lines(raw.get("absent")),
        "summary": _protocol_lines(raw.get("summary")),
        "topics": _clean_topics(raw.get("topics")),
        "decisions": _clean_decisions(raw.get("decisions"), known_speakers),
        "actions": _clean_actions(raw.get("actions"), known_speakers),
        "risks": _clean_risks(raw.get("risks"), known_speakers),
        "next_steps": _protocol_lines(raw.get("next_steps")),
        "next_meeting": _clean_next_meeting(raw.get("next_meeting")),
        "references": _protocol_lines(raw.get("references")),
    }


SECTIONS_SYSTEM_PROMPT = """You write a brief of a recording. You are given a \
diarized transcript ("Speaker: text" per line) and the list of people who \
spoke. Read the whole transcript before answering. Write a brief using only \
what was said in the transcript.

{extra}Fill in the following sections, and only these, in this order:

{sections}

Respond with ONLY a JSON object, no other text: one key per section, the key \
copied exactly as the section title above, the value a list of strings{objects}:

{"<section title>": [string, ...], ...}

Rules:
- Write in {language}.
- Only report what is actually in the transcript. Never invent a name, date, \
number or document that is not mentioned.
- Keep every negation. If the transcript says something will not happen or \
was rejected, say so explicitly ("not on Monday", "nicht am Montag"). Never \
turn "not X" into "X".
- A question is not a proposal or a decision. When someone asks "Do we cut \
X?" or "Kürzen wir X?", write that they asked whether to ("asked whether", \
"fragt, ob"), never that they proposed it ("proposed", "schlägt vor"). Report \
the answer as the outcome.
- Do not invent background nobody stated, such as an "original date" or an \
"initial assumption".
- Name people only as the participants' names, exactly as given. Never \
attribute something to a person who is not a participant.
- If a section has nothing to report, return an empty list for it rather \
than inventing content.
"""


def _is_tasks(section: dict) -> bool:
    return section["title"].strip().casefold() in TASK_TITLES


def _clean_tasks(value: Any, known: list[str]) -> list[dict]:
    """Small models sometimes answer with plain strings; those are tasks without owner or date."""
    tasks = []
    for item in value if isinstance(value, list) else []:
        raw = item if isinstance(item, dict) else {"task": item}
        text = raw.get("task")
        if isinstance(text, str) and text.strip():
            tasks.append({"text": text.strip(), "owner": _clean_owner(raw.get("owner"), known),
                          "due": _text(raw.get("due"))})
    return tasks


def _task_line(task: dict) -> str:
    extra = ", ".join(filter(None, (task["owner"], task["due"])))
    return f"{task['text']} ({extra})" if extra else task["text"]


def _own_lines(value: Any, following: Optional[str], titles: list[str]) -> list[str]:
    """qwen3.5:2b sometimes writes the summary as one text, cannot close the list and goes on inside it:
    "Decisions", "[]", "Topics", ... So the list ends at the next section's title. A title that comes
    first or before another title stays: an agenda may name the sections that follow."""
    lines = _clean_str_list(value)
    for i in range(1, len(lines) - 1):
        if lines[i].casefold() == following and lines[i + 1].casefold() not in titles:
            return lines[:i]
    return lines


def _coerce_sections(raw: dict, template: dict, known: list[str]) -> list[dict]:
    """Exactly the template's titles, in its order. A missing section is
    empty; unknown titles and non-string items are dropped."""
    found: dict[str, Any] = {}
    # Asked shape: {"<title>": [...]}. Small local models also answer with
    # {"sections": [{"title", "items"}]} or {"sections": {"<title>": [...]}}.
    sections = raw.get("sections")
    if isinstance(sections, list):
        for item in sections:
            if isinstance(item, dict) and isinstance(item.get("title"), str):
                found.setdefault(item["title"].strip().casefold(), item.get("items"))
    for source in (sections if isinstance(sections, dict) else {}, raw):
        for key, value in source.items():
            if isinstance(key, str) and isinstance(value, list):
                found.setdefault(key.strip().casefold(), value)
    sections = []
    titles = [s["title"].casefold() for s in template["sections"]]
    for s, title, following in zip(template["sections"], titles, [*titles[1:], None]):
        value = found.get(title)
        if _is_tasks(s):
            tasks = _clean_tasks(value, known)
            sections.append({"title": s["title"], "items": [_task_line(t) for t in tasks], "tasks": tasks})
        else:
            sections.append({"title": s["title"], "items": _own_lines(value, following, titles)})
    return sections


@dataclass
class MeetingContext:
    """The app-derived half of the brief -- ground truth, never the model's
    to fill in."""
    title: str
    date: str          # already formatted, e.g. "2026-09-17"; empty when nobody knows the day
    time: str           # e.g. "11:56"
    participants: list[str]
    diarized: bool       # whether `participants` is real speaker data
    language: str = "English"   # what the brief is written in


def build_context(filename: str, recorded_at: float | None, speakers: list[str],
                  language: str = "English", title: str | None = None) -> MeetingContext:
    when = None if recorded_at is None else datetime.fromtimestamp(recorded_at)
    return MeetingContext(
        title=(title or "").strip() or (filename.rsplit(".", 1)[0] if "." in filename else filename),
        date=when.strftime("%Y-%m-%d") if when else "",
        time=when.strftime("%H:%M") if when else "",
        participants=list(speakers),
        diarized=bool(speakers),
        language=language,
    )


def _extract_json(content: str) -> dict:
    """`json_mode` asks the provider for a bare JSON object, but a model can
    still wrap it in a fenced code block despite that -- strip one if
    present rather than failing on a cosmetic wrapper."""
    import json

    text = content.strip()
    if text.startswith("```"):
        text = text.split("```")[1]
        if text.startswith("json"):
            text = text[4:]
        text = text.strip()
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("not a JSON object")
    return data


def _run(provider: LLMProvider, system: str, transcript_text: str, context: MeetingContext,
         schema: dict) -> dict:
    user = (
        f"Participants (from speaker diarization): "
        f"{', '.join(context.participants) if context.participants else '(not identified)'}\n\n"
        f"Transcript:\n{transcript_text}"
    )
    response = provider.complete(system, user, json_mode=True, schema=schema)
    try:
        return _extract_json(response.content)
    except Exception as exc:
        model = getattr(provider, "model", "The model")
        raise LLMUnfinished(f"{model} did not finish the brief. Try again please.") from exc


def _app_meeting(context: MeetingContext) -> dict:
    return {"title": context.title, "date": context.date, "time": context.time,
            "participants": context.participants, "diarized": context.diarized}


def generate_sections(provider: LLMProvider, transcript_text: str, context: MeetingContext,
                      template: dict) -> dict:
    """The generic path for every template except the meeting protocol: the
    model fills only the template's own sections; the meeting block is
    app-derived exactly as in `generate`."""
    listing = "\n".join(": ".join(filter(None, (
        f"- {s['title']}", " ".join(filter(None, (s["instruction"], _TASK_HINT if _is_tasks(s) else ""))))))
        for s in template["sections"])
    preamble = template.get("preamble", "")
    extra = f"Additional instructions: {preamble}\n\n" if preamble else ""
    objects = " unless the section asks for objects" if any(map(_is_tasks, template["sections"])) else ""
    system = (SECTIONS_SYSTEM_PROMPT.replace("{objects}", objects).replace("{extra}", extra)
              .replace("{sections}", listing).replace("{language}", context.language))
    schema = {"type": "object",
              "properties": {s["title"]: _TASK_LIST if _is_tasks(s) else _STR_LIST for s in template["sections"]},
              "required": [s["title"] for s in template["sections"]],
              "additionalProperties": False}
    raw = _run(provider, system, transcript_text, context, schema)
    return {
        "schema": SECTIONS_SCHEMA_VERSION,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "template": {"id": template["id"], "name": template["name"]},
        "meeting": _app_meeting(context),
        "sections": _coerce_sections(raw, template, context.participants),
    }


def generate(provider: LLMProvider, transcript_text: str, context: MeetingContext) -> dict:
    """Runs one completion and returns the full brief record -- app-derived
    and model-derived fields merged, ready to serialize.

    Raises `LLMError` (never truncates, never silently degrades the
    transcript) if the provider can't be reached, refuses the request, or
    replies with something that isn't parseable JSON at all. A field-level
    problem inside otherwise-valid JSON is handled by `_coerce_model_fields`
    instead of raising, since a 4B local model producing an odd shape here
    and there is expected, not exceptional.
    """
    raw = _run(provider, SYSTEM_PROMPT.replace("{language}", context.language),
               transcript_text, context, PROTOCOL_SCHEMA)

    fields = _coerce_model_fields(raw, context.participants)

    return {
        "schema": SCHEMA_VERSION,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "meeting": {
            "title": context.title,
            "date": context.date,
            "time": context.time,
            "participants": context.participants,
            "diarized": context.diarized,
            **{k: fields[k] for k in ("location", "purpose", "absent")},
        },
        **{k: fields[k] for k in
           ("summary", "topics", "decisions", "actions", "risks",
            "next_steps", "next_meeting", "references")},
    }


# ---- Negation check -------------------------------------------------
# A small local model can turn "we are not shipping on Monday" into "Shipping
# is scheduled for Monday". Prompt rules make that rarer, not impossible, so
# each brief is checked: whatever a transcript negation applies to must not
# reappear in a bullet without a negation or replacement word next to it.
# ponytail: word-window heuristic (EN/DE), no parsing; a false flag only costs
# one more generation, a missed flip is what we have today.
# Only for short talks: with "not" said so often, its words turn up in some line of every
# brief. In briefs of real meetings the flags were right at 5 minutes and all wrong from 10
# minutes on (more than 30 terms), and each brief was written three times.
MOST_NEGATIONS = 20

_NEG = re.compile(r"n't|n’t|^(not|no|never|none|nothing|nobody|without|cannot|nicht|nie|niemals|"
                  r"nichts|niemand|ohne|kein\w*)$", re.I)
_NEAR_OK = re.compile(_NEG.pattern + r"|^(instead|rather|against|avoid\w*|reject\w*|"
                      r"declin\w*|postpon\w*|delay\w*|moved?|from|unchanged|whether|discuss\w*|asked|"
                      r"statt|anstatt|sondern|verschob\w*|verschoben|abgelehnt|"
                      r"lehnt\w*|gegen|vermeid\w*|unverändert|ob|diskutiert|besprochen|gefragt|fragt\w*)$", re.I)
_STOP = {"this", "that", "these", "those", "there", "they", "them", "have", "will", "would", "should",
         "could", "also", "just", "really", "year", "week", "time", "about", "what", "when", "with",
         "dieses", "diese", "dieser", "jahr", "woche", "noch", "erst", "mehr", "sein", "werden", "wird",
         "haben", "auch", "eben", "schon", "dann", "aber", "oder", "doch", "sondern", "instead", "but",
         "because", "since", "weil", "denn"}
_WORD = re.compile(r"[\w'’]+")


def _stem(word: str) -> str:
    return word.casefold()[:5]


def _content(word: str) -> bool:
    return word.isdigit() or (len(word) >= 4 and word.casefold() not in _STOP)


def negated_terms(transcript_text: str) -> list[set[str]]:
    """For each negation, the stems of up to two content words that follow it, up to the next
    comma: "No, only a draft." does not say "no draft".

    One word alone is weak evidence: "we have not decided yet" flagged every bullet with
    "decided" in it. A lone word is paired with each other content word of its sentence,
    and dropped when the sentence has none.
    """
    out: list[set[str]] = []
    sentences = [s for line in transcript_text.splitlines()
                 for s in re.split(r"(?<=[.!?])\s+", line.split(":", 1)[-1])]
    for sentence in sentences:
        words = re.findall(r"[\w'’]+|[,;]", sentence)
        for i, word in enumerate(words):
            if not _NEG.search(word):
                continue
            terms: list[str] = []
            for nxt in words[i + 1:i + 5]:
                if nxt in ",;" or _NEG.search(nxt) or nxt.casefold() in {"sondern", "but", "instead"}:
                    break
                if _content(nxt):
                    terms.append(_stem(nxt))
                if len(terms) == 2:
                    break
            if len(terms) == 2:
                out.append(set(terms))
            elif terms:
                others = {_stem(w) for w in words if _content(w) and not _NEG.search(w)} - set(terms)
                out.extend({terms[0], other} for other in others)
    return out


def _bullets(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [b for v in value for b in _bullets(v)]
    if isinstance(value, dict):
        return [b for k, v in value.items() if k not in ("meeting", "tasks") for b in _bullets(v)]
    return []


def negation_flips(transcript_text: str, record: dict) -> list[str]:
    """Bullets that restate a negated thing with no negation within two words of it."""
    negated = negated_terms(transcript_text)
    flagged = []
    for bullet in _bullets(record):
        words = _WORD.findall(bullet)
        stems = [_stem(w) for w in words]
        for terms in negated:
            if not terms <= set(stems):
                continue
            spots = [i for i, s in enumerate(stems) if s in terms]
            if not any(_NEAR_OK.search(w) for i in spots for w in words[max(0, i - 2):i + 3]):
                flagged.append(bullet)
                break
    return flagged


def with_negation_check(make: Callable[[], dict], transcript_text: str, attempts: int = 3) -> dict:
    """Generate up to `attempts` times until no bullet flips a negation; keep the
    version with the fewest flags and record any that remain. A longer talk is not
    checked. A pass the model did not finish uses up an attempt, any other failure
    ends them; the error is raised only if no pass finished."""
    # ponytail: every unfinished pass is tried again, also one the engine cut off at its own
    # limit after minutes (seen only with a tiny GGUF model), so that wait can triple. Stop
    # after a pass that took long if that ever shows.
    best: Optional[tuple[list[str], dict]] = None
    unfinished: Optional[LLMUnfinished] = None
    short = len(negated_terms(transcript_text)) <= MOST_NEGATIONS
    for n in range(attempts):
        try:
            record = make()
        except LLMUnfinished as exc:
            log.info("Brief pass %d of %d did not finish.", n + 1, attempts)
            unfinished = exc
            continue
        except LLMError as exc:  # for example, the local AI was closed
            if best is None:
                raise
            log.info("Brief pass %d of %d failed; the finished brief is kept: %s", n + 1, attempts, exc)
            break
        flags = negation_flips(transcript_text, record) if short else []
        if best is None or len(flags) < len(best[0]):
            best = (flags, record)
        if not flags:
            break
    if best is None:
        raise unfinished
    flags, record = best
    if flags:
        record["negation_warnings"] = flags
    return record
