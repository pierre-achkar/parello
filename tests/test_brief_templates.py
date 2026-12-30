"""Brief templates: generic generation, language, and the template store."""

import json
from types import SimpleNamespace

import pytest

from parello.api.stores.brief_templates import BUILTIN_IDS, BriefTemplateStore, sections_from_prompt
from parello.api.stores.prefs import clean
from parello.llm import brief
from parello.llm.render import render_markdown, render_sections_markdown

TEMPLATE = {"id": "t", "name": "Mine", "sections": [
    {"title": "Done", "instruction": "what was done"},
    {"title": "Blockers", "instruction": ""},
]}


class Fake:
    def __init__(self, content):
        self.content, self.system, self.schema = content, None, None

    def complete(self, system, user, json_mode=False, schema=None):
        self.system, self.schema = system, schema
        return SimpleNamespace(content=self.content)


def ctx(language="English"):
    return brief.build_context("meeting.wav", 0, ["Ann", "Bob"], language)


def test_sections_keep_requested_titles_in_order_and_drop_junk():
    raw = {"sections": [
        {"title": "blockers", "items": ["Waiting on infra", 3, "", None]},
        {"title": "Invented", "items": ["x"]},
        "nonsense",
    ]}
    record = brief.generate_sections(Fake(json.dumps(raw)), "Ann: hi", ctx(), TEMPLATE)
    assert record["schema"] == "brief/sections-v1"
    assert record["template"] == {"id": "t", "name": "Mine"}
    assert record["sections"] == [{"title": "Done", "items": []},
                                  {"title": "Blockers", "items": ["Waiting on infra"]}]
    assert record["meeting"]["participants"] == ["Ann", "Bob"]


@pytest.mark.parametrize("raw", [
    {"Done": ["Shipped"], "blockers": ["Infra"]},                      # the asked shape
    {"sections": {"Done": ["Shipped"], "Blockers": ["Infra"]}},        # keyed, nested
])
def test_sections_accept_title_keyed_shapes(raw):
    record = brief.generate_sections(Fake(json.dumps(raw)), "t", ctx(), TEMPLATE)
    assert record["sections"] == [{"title": "Done", "items": ["Shipped"]},
                                  {"title": "Blockers", "items": ["Infra"]}]


@pytest.mark.parametrize("done, shown", [
    (["Shipped", "Blockers", "[]"], ["Shipped"]),             # both seen with qwen3.5:2b
    (["Shipped", "Blockers", "Infra is down"], ["Shipped"]),
    (["Blockers", "Infra"], ["Blockers", "Infra"]),           # an agenda can name the next section
    (["Welcome", "Blockers", "Done"], ["Welcome", "Blockers", "Done"]),
])
def test_a_list_ends_where_the_model_goes_on_with_the_next_section(done, shown):
    record = brief.generate_sections(Fake(json.dumps({"Done": done, "Blockers": ["Infra"]})), "t", ctx(), TEMPLATE)
    assert record["sections"] == [{"title": "Done", "items": shown}, {"title": "Blockers", "items": ["Infra"]}]


def test_a_line_stands_only_once_in_its_list():
    raw = {"Done": ["Ann: buy a key box.", "Shipped", "Ann: buy a key box. "], "Blockers": ["Shipped"]}   # qwen3.5:2b
    record = brief.generate_sections(Fake(json.dumps(raw)), "t", ctx(), TEMPLATE)
    assert [s["items"] for s in record["sections"]] == [["Ann: buy a key box.", "Shipped"], ["Shipped"]]


def test_field_names_the_model_writes_into_a_list_of_a_protocol_are_left_out():
    # As qwen3.5:2b wrote them about a real meeting.
    raw = {"summary": ["We move.", "topics", "decisions", "next_steps", "references"],
           "topics": [{"title": "Move", "discussion": ["In May.", "outcome"],
                       "outcome": ["Agreed.", "title", "discussion", "outcome"]}],
           "next_steps": ["Pack.", "next_meeting"]}
    record = brief.generate(Fake(json.dumps(raw)), "t", ctx())
    assert record["summary"] == ["We move."]
    assert record["topics"] == [{"title": "Move", "discussion": ["In May."], "outcome": ["Agreed."]}]
    assert record["next_steps"] == ["Pack."]


@pytest.mark.parametrize("content", ['{"sections": "x"}', '{"other": 1}', '{"sections": [null]}'])
def test_malformed_section_output_degrades_to_empty_sections(content):
    record = brief.generate_sections(Fake(content), "t", ctx(), TEMPLATE)
    assert [s["items"] for s in record["sections"]] == [[], []]


def test_non_json_output_counts_as_unfinished():
    with pytest.raises(brief.LLMUnfinished):
        brief.generate_sections(Fake("nope"), "t", ctx(), TEMPLATE)


def test_prompt_lists_sections_and_uses_the_language_for_both_paths():
    fake = Fake('{"sections": []}')
    brief.generate_sections(fake, "t", ctx("German"), TEMPLATE)
    assert "- Done: what was done" in fake.system and "Write in German." in fake.system
    fake = Fake("{}")
    brief.generate(fake, "t", ctx("German"))
    assert "Write in German." in fake.system and "{language}" not in fake.system


def test_language_selection():
    assert brief.language_name("auto", "de") == "German"
    assert brief.language_name("auto", "de-CH") == "German"
    assert brief.language_name("auto", None) == "English"
    assert brief.language_name("auto", "xx") == "English"
    assert brief.language_name("en", "de") == "English"
    assert brief.language_name("de", "en") == "German"


def test_sections_markdown():
    record = brief.generate_sections(Fake('{"sections": [{"title": "Done", "items": ["A"]}]}'),
                                     "t", ctx(), TEMPLATE)
    md = render_sections_markdown(record)
    assert md.startswith("# Mine") and "## Done\n\n- A" in md
    assert "## Blockers\n\n*Nothing noted.*" in md


@pytest.mark.parametrize(("recorded_at", "shown"), [(0, True), (None, False)])
def test_markdown_names_the_day_only_when_it_is_known(recorded_at, shown):
    context = brief.build_context("meeting.wav", recorded_at, ["Ann"])
    for text in (render_markdown(brief.generate(Fake("{}"), "t", context)),
                 render_sections_markdown(brief.generate_sections(Fake("{}"), "t", context, TEMPLATE))):
        assert ("| **Date** |" in text, "| **Time** |" in text) == (shown, shown)
        assert "| **Participants** | Ann |" in text


def test_prefs_clean_brief_settings():
    assert clean({})["brief_template"] == "protocol" and clean({})["brief_language"] == "auto"
    assert clean({"brief_language": "fr", "brief_template": 5})["brief_language"] == "auto"
    assert clean({"brief_language": "de", "brief_template": "abc"})["brief_template"] == "abc"


def test_store_crud_persists_and_protects_builtins(tmp_path):
    path = tmp_path / "t.json"
    store = BriefTemplateStore(path)
    assert {t["id"] for t in store.list() if t["builtin"]} == BUILTIN_IDS
    added = store.add("  Retro ", "## Went well\nx")
    assert added["name"] == "Retro" and not added["builtin"]
    assert BriefTemplateStore(path).get(added["id"])["prompt"] == "## Went well\nx"
    store.update(added["id"], "Retro 2", "## A")
    assert BriefTemplateStore(path).get(added["id"])["name"] == "Retro 2"
    for builtin in BUILTIN_IDS:
        with pytest.raises(ValueError):
            store.remove(builtin)
    store.remove(added["id"])
    assert all(t["builtin"] for t in BriefTemplateStore(path).list())
    assert json.loads(path.read_text())["version"] == 2


def test_builtin_default_prompt_follows_the_prototype_format():
    short = BriefTemplateStore(None).get("short-summary")
    assert short["prompt"].startswith("## Summary\nTwo to four sentences")


def test_the_protocol_lists_every_part_its_brief_can_have():
    # The titles and their order in a finished brief: frontend/src/components/BriefPanel.tsx (Protocol).
    _, sections = sections_from_prompt(BriefTemplateStore(None).get("protocol")["prompt"])
    assert [s["title"] for s in sections] == [
        "Summary", "Decisions", "Action items", "Topics", "Open questions and risks",
        "Next steps", "Next meeting", "References"]
    assert all(s["instruction"] for s in sections)


def test_a_protocol_that_was_only_renamed_before_still_writes_the_whole_protocol(tmp_path):
    """Until 0.1.2 the protocol listed three parts, and renaming it stored that text next to the new name."""
    old = ("## Summary\nSummarize what the meeting was about and its outcome.\n\n"
           "## Decisions\nList decisions the speakers made.\n\n"
           "## Action items\nList agreed actions with owners and due dates when stated.")
    path = tmp_path / "t.json"

    def stored(prompt, template_id="protocol"):
        path.write_text(json.dumps({"version": 2, "templates": [{"id": "copy", "name": "My copy", "prompt": old}],
                                    "builtin_overrides": {template_id: {"name": "Team notes", "prompt": prompt}}}))
        return BriefTemplateStore(path)

    renamed = stored(old).get("protocol")
    assert (renamed["name"], renamed["edited"]) == ("Team notes", True)
    assert renamed["prompt"] == renamed["default_prompt"]          # what the brief compares
    assert stored(old).get("copy")["prompt"] == old                # a copy had these three parts, and keeps them
    assert stored(old + "\nBe brief.").get("protocol")["prompt"] == old + "\nBe brief."    # so does an edited one
    assert stored(old, "stand-up").get("stand-up")["prompt"] == old


def test_builtin_edit_is_an_override_and_restoring_the_default_drops_it(tmp_path):
    path = tmp_path / "t.json"
    store = BriefTemplateStore(path)
    default = store.get("stand-up")
    assert default["edited"] is False and default["default_name"] == "Stand-up"
    edited = store.update("stand-up", "Daily", "## Done\nx")
    assert (edited["name"], edited["prompt"], edited["edited"]) == ("Daily", "## Done\nx", True)
    again = BriefTemplateStore(path).get("stand-up")
    assert again["name"] == "Daily" and again["default_prompt"] == default["prompt"]
    restored = store.update("stand-up", default["default_name"], default["default_prompt"])
    assert restored["edited"] is False
    assert json.loads(path.read_text())["builtin_overrides"] == {}


def test_version_1_section_templates_load_as_prompts(tmp_path):
    path = tmp_path / "t.json"
    path.write_text(json.dumps({"version": 1, "templates": [
        {"id": "old", "name": "Retro", "sections": [{"title": "Wins", "instruction": "good things"}]}]}))
    store = BriefTemplateStore(path)
    assert store.get("old")["prompt"] == "## Wins\ngood things"
    store.add("New", "## A")
    saved = json.loads(path.read_text())
    assert saved["version"] == 2 and saved["templates"][0]["prompt"].endswith("## Wins\ngood things")


@pytest.mark.parametrize("name,prompt", [
    ("", "x"), ("x" * 61, "x"), ("ok", ""), ("ok", "   "), ("ok", "x" * 4001),
    ("ok", "\n".join(f"## S{i}" for i in range(13))), ("ok", None),
])
def test_store_rejects_invalid_templates(tmp_path, name, prompt):
    with pytest.raises(ValueError):
        BriefTemplateStore(tmp_path / "t.json").add(name, prompt)


def test_sections_from_prompt():
    assert sections_from_prompt("Plain text") == ("", [{"title": "Brief", "instruction": "Plain text"}])
    pre, sections = sections_from_prompt("Be brief.\n\n## A\nfirst\nline\n\n### B\n\n   # C\nlast")
    assert pre == "Be brief."
    assert sections == [{"title": "A", "instruction": "first\nline"},
                        {"title": "B", "instruction": ""}, {"title": "C", "instruction": "last"}]


def test_preamble_is_passed_as_additional_instructions_only_when_present():
    fake = Fake("{}")
    brief.generate_sections(fake, "t", ctx(), {**TEMPLATE, "preamble": "Be terse."})
    assert "Additional instructions: Be terse." in fake.system
    brief.generate_sections(fake, "t", ctx(), TEMPLATE)
    assert "Additional instructions" not in fake.system
    assert "using only what was said in the transcript" in fake.system


def test_long_instructions_are_not_truncated():
    fake = Fake("{}")
    long = "x" * 3000
    brief.generate_sections(fake, "t", ctx(), {"id": "t", "name": "n", "sections": [
        {"title": "A", "instruction": long}]})
    assert long in fake.system


def test_sections_schema_requires_template_titles_in_order():
    fake = Fake("{}")
    brief.generate_sections(fake, "t", ctx(), TEMPLATE)
    assert fake.schema["required"] == ["Done", "Blockers"] == list(fake.schema["properties"])
    assert fake.schema["additionalProperties"] is False
    assert fake.schema["properties"]["Done"] == {"type": "array", "items": {"type": "string"}}


def test_protocol_schema_matches_the_fields_the_brief_reads():
    fake = Fake("{}")
    brief.generate(fake, "t", ctx())
    assert fake.schema["required"] == ["location", "purpose", "absent", "summary", "topics", "decisions",
                                       "actions", "risks", "next_steps", "next_meeting", "references"]
    assert fake.schema["properties"]["decisions"]["items"]["properties"]["status"]["enum"] == ["Final", "Tentative"]
    assert fake.schema["properties"]["actions"]["items"]["properties"]["owner"]["type"] == ["string", "null"]


TASKS = {"id": "t", "name": "Mine", "sections": [{"title": "Decisions", "instruction": ""},
                                                 {"title": "Action items", "instruction": "Agreed ones."}]}


def test_owner_and_due_date_are_asked_for_in_protocol_briefs_only():
    # Asked for them, local models list a suggestion nobody answered as an agreed task.
    fake = Fake(json.dumps({"Decisions": ["Go."], "Action items": ["Ann will send the plan by Friday."]}))
    record = brief.generate_sections(fake, "Ann: hi", ctx(), TASKS)
    assert record["sections"][1] == {"title": "Action items", "items": ["Ann will send the plan by Friday."]}
    assert fake.schema["properties"]["Action items"] == brief._STR_LIST
    assert "object with task" not in fake.system


def test_task_sections_carry_owner_and_due_date(monkeypatch):
    monkeypatch.setattr(brief, "TASK_TITLES", {"action items"})
    fake = Fake(json.dumps({"Decisions": ["Go."], "Action items": [
        {"task": "Send the plan", "owner": "Ann", "due": "Friday"}, {"task": "Book", "owner": "Nobody", "due": None},
        "Call Lena", {"task": " "}, 4]}))
    record = brief.generate_sections(fake, "Ann: hi", ctx(), TASKS)
    decisions, actions = record["sections"]
    assert "tasks" not in decisions
    assert actions["tasks"] == [{"text": "Send the plan", "owner": "Ann", "due": "Friday"},
                                {"text": "Book", "owner": None, "due": None},
                                {"text": "Call Lena", "owner": None, "due": None}]
    assert actions["items"] == ["Send the plan (Ann, Friday)", "Book", "Call Lena"]
    assert fake.schema["properties"]["Decisions"] == brief._STR_LIST
    assert fake.schema["properties"]["Action items"] == brief._TASK_LIST
    assert "- Decisions\n- Action items: Agreed ones. Each entry is an object" in fake.system


def test_negation_check_reads_each_task_once():
    assert brief._bullets({"sections": [{"title": "T", "items": ["Ship"], "tasks": [{"text": "Ship"}]}]}).count("Ship") == 1


def test_only_task_templates_are_told_about_objects(monkeypatch):
    monkeypatch.setattr(brief, "TASK_TITLES", {"action items"})
    plain, tasked = Fake("{}"), Fake("{}")
    brief.generate_sections(plain, "Ann: hi", ctx(), TEMPLATE)
    brief.generate_sections(tasked, "Ann: hi", ctx(), TASKS)
    assert "the value a list of strings:\n" in plain.system
    assert "objects" not in plain.system
    assert "the value a list of strings unless the section asks for objects:\n" in tasked.system


@pytest.mark.parametrize("null", ["null", " NULL ", " ", None])
def test_the_word_null_counts_as_empty_in_protocol_briefs(null):
    raw = {"location": null, "purpose": null, "absent": [],
           "decisions": [{"decision": "Go.", "rationale": null, "status": "Final"}],
           "actions": [{"action": "Send the plan", "owner": null, "due_date": null}],
           "risks": [{"question": "Who pays?", "owner": null, "follow_up": null}],
           "next_meeting": {"date": null, "purpose": null, "expected_inputs": []}}
    no_names = brief.build_context("meeting.wav", 0, [])
    record = brief.generate(Fake(json.dumps(raw)), "hi", no_names)
    assert (record["meeting"]["location"], record["meeting"]["purpose"], record["meeting"]["absent"]) == (None, None, [])
    assert record["decisions"][0]["rationale"] == ""
    assert (record["actions"][0]["owner"], record["actions"][0]["due_date"]) == (None, None)
    assert (record["risks"][0]["owner"], record["risks"][0]["follow_up"]) == (None, None)
    assert record["next_meeting"] == {"date": None, "purpose": None, "expected_inputs": []}


def test_text_that_only_contains_null_is_kept():
    raw = {"actions": [{"action": "Fix it", "owner": "Null Island", "due_date": "Friday"}]}
    record = brief.generate(Fake(json.dumps(raw)), "hi", brief.build_context("meeting.wav", 0, []))
    assert (record["actions"][0]["owner"], record["actions"][0]["due_date"]) == ("Null Island", "Friday")


def test_a_line_that_says_null_is_kept():
    # German for zero, for example the answer to "how many open tickets".
    raw = {"Done": ["Null", " "], "Blockers": []}
    record = brief.generate_sections(Fake(json.dumps(raw)), "t", ctx("German"), TEMPLATE)
    assert record["sections"][0]["items"] == ["Null"]


def test_the_text_of_a_protocol_says_where_nothing_was_noted():
    raw = {"topics": [{"title": "Move", "discussion": ["In May."], "outcome": []}],
           "next_meeting": {"date": "Monday", "purpose": None, "expected_inputs": []}}
    md = render_markdown(brief.generate(Fake(json.dumps(raw)), "t", ctx()))
    for part in ("2. Executive Summary", "4. Decisions", "5. Action Items", "6. Open Questions / Risks",
                 "7. Next Steps", "9. References"):
        assert f"## {part}\n\n*Nothing noted.*\n" in md
    assert "### 3.1 Move\n\n**Context / Discussion**\n\n- In May.\n\n---" in md      # no empty "Outcome"
    assert "## 8. Next Meeting\n\n- **Date:** Monday\n\n---" in md
    assert [line for line in md.splitlines() if line.strip() == "-" or line.endswith("|  |")] == []
    assert "## 8. Next Meeting\n\n*Nothing noted.*\n" in render_markdown(brief.generate(Fake("{}"), "t", ctx()))


def test_prefs_clean_brief_settings():
    assert clean({})["brief_template"] == "protocol" and clean({})["brief_language"] == "auto"
    assert clean({"brief_language": "fr", "brief_template": 5})["brief_language"] == "auto"
    assert clean({"brief_language": "de", "brief_template": "abc"})["brief_template"] == "abc"


def test_store_crud_persists_and_protects_builtins(tmp_path):
    path = tmp_path / "t.json"
    store = BriefTemplateStore(path)
    assert {t["id"] for t in store.list() if t["builtin"]} == BUILTIN_IDS
    added = store.add("  Retro ", "## Went well\nx")
    assert added["name"] == "Retro" and not added["builtin"]
    assert BriefTemplateStore(path).get(added["id"])["prompt"] == "## Went well\nx"
    store.update(added["id"], "Retro 2", "## A")
    assert BriefTemplateStore(path).get(added["id"])["name"] == "Retro 2"
    for builtin in BUILTIN_IDS:
        with pytest.raises(ValueError):
            store.remove(builtin)
    store.remove(added["id"])
    assert all(t["builtin"] for t in BriefTemplateStore(path).list())
    assert json.loads(path.read_text())["version"] == 2


def test_builtin_default_prompt_follows_the_prototype_format():
    short = BriefTemplateStore(None).get("short-summary")
    assert short["prompt"].startswith("## Summary\nTwo to four sentences")


def test_the_protocol_lists_every_part_its_brief_can_have():
    # The titles and their order in a finished brief: frontend/src/components/BriefPanel.tsx (Protocol).
    _, sections = sections_from_prompt(BriefTemplateStore(None).get("protocol")["prompt"])
    assert [s["title"] for s in sections] == [
        "Summary", "Decisions", "Action items", "Topics", "Open questions and risks",
        "Next steps", "Next meeting", "References"]
    assert all(s["instruction"] for s in sections)


def test_a_protocol_that_was_only_renamed_before_still_writes_the_whole_protocol(tmp_path):
    """Until 0.1.2 the protocol listed three parts, and renaming it stored that text next to the new name."""
    old = ("## Summary\nSummarize what the meeting was about and its outcome.\n\n"
           "## Decisions\nList decisions the speakers made.\n\n"
           "## Action items\nList agreed actions with owners and due dates when stated.")
    path = tmp_path / "t.json"

    def stored(prompt, template_id="protocol"):
        path.write_text(json.dumps({"version": 2, "templates": [{"id": "copy", "name": "My copy", "prompt": old}],
                                    "builtin_overrides": {template_id: {"name": "Team notes", "prompt": prompt}}}))
        return BriefTemplateStore(path)

    renamed = stored(old).get("protocol")
    assert (renamed["name"], renamed["edited"]) == ("Team notes", True)
    assert renamed["prompt"] == renamed["default_prompt"]          # what the brief compares
    assert stored(old).get("copy")["prompt"] == old                # a copy had these three parts, and keeps them
    assert stored(old + "\nBe brief.").get("protocol")["prompt"] == old + "\nBe brief."    # so does an edited one
    assert stored(old, "stand-up").get("stand-up")["prompt"] == old


def test_builtin_edit_is_an_override_and_restoring_the_default_drops_it(tmp_path):
    path = tmp_path / "t.json"
    store = BriefTemplateStore(path)
    default = store.get("stand-up")
    assert default["edited"] is False and default["default_name"] == "Stand-up"
    edited = store.update("stand-up", "Daily", "## Done\nx")
    assert (edited["name"], edited["prompt"], edited["edited"]) == ("Daily", "## Done\nx", True)
    again = BriefTemplateStore(path).get("stand-up")
    assert again["name"] == "Daily" and again["default_prompt"] == default["prompt"]
    restored = store.update("stand-up", default["default_name"], default["default_prompt"])
    assert restored["edited"] is False
    assert json.loads(path.read_text())["builtin_overrides"] == {}


def test_version_1_section_templates_load_as_prompts(tmp_path):
    path = tmp_path / "t.json"
    path.write_text(json.dumps({"version": 1, "templates": [
        {"id": "old", "name": "Retro", "sections": [{"title": "Wins", "instruction": "good things"}]}]}))
    store = BriefTemplateStore(path)
    assert store.get("old")["prompt"] == "## Wins\ngood things"
    store.add("New", "## A")
    saved = json.loads(path.read_text())
    assert saved["version"] == 2 and saved["templates"][0]["prompt"].endswith("## Wins\ngood things")


@pytest.mark.parametrize("name,prompt", [
    ("", "x"), ("x" * 61, "x"), ("ok", ""), ("ok", "   "), ("ok", "x" * 4001),
    ("ok", "\n".join(f"## S{i}" for i in range(13))), ("ok", None),
])
def test_store_rejects_invalid_templates(tmp_path, name, prompt):
    with pytest.raises(ValueError):
        BriefTemplateStore(tmp_path / "t.json").add(name, prompt)


def test_sections_from_prompt():
    assert sections_from_prompt("Plain text") == ("", [{"title": "Brief", "instruction": "Plain text"}])
    pre, sections = sections_from_prompt("Be brief.\n\n## A\nfirst\nline\n\n### B\n\n   # C\nlast")
    assert pre == "Be brief."
    assert sections == [{"title": "A", "instruction": "first\nline"},
                        {"title": "B", "instruction": ""}, {"title": "C", "instruction": "last"}]


def test_preamble_is_passed_as_additional_instructions_only_when_present():
    fake = Fake("{}")
    brief.generate_sections(fake, "t", ctx(), {**TEMPLATE, "preamble": "Be terse."})
    assert "Additional instructions: Be terse." in fake.system
    brief.generate_sections(fake, "t", ctx(), TEMPLATE)
    assert "Additional instructions" not in fake.system
    assert "using only what was said in the transcript" in fake.system


def test_long_instructions_are_not_truncated():
    fake = Fake("{}")
    long = "x" * 3000
    brief.generate_sections(fake, "t", ctx(), {"id": "t", "name": "n", "sections": [
        {"title": "A", "instruction": long}]})
    assert long in fake.system


def test_sections_schema_requires_template_titles_in_order():
    fake = Fake("{}")
    brief.generate_sections(fake, "t", ctx(), TEMPLATE)
    assert fake.schema["required"] == ["Done", "Blockers"] == list(fake.schema["properties"])
    assert fake.schema["additionalProperties"] is False
    assert fake.schema["properties"]["Done"] == {"type": "array", "items": {"type": "string"}}


def test_protocol_schema_matches_the_fields_the_brief_reads():
    fake = Fake("{}")
    brief.generate(fake, "t", ctx())
    assert fake.schema["required"] == ["location", "purpose", "absent", "summary", "topics", "decisions",
                                       "actions", "risks", "next_steps", "next_meeting", "references"]
    assert fake.schema["properties"]["decisions"]["items"]["properties"]["status"]["enum"] == ["Final", "Tentative"]
    assert fake.schema["properties"]["actions"]["items"]["properties"]["owner"]["type"] == ["string", "null"]


TASKS = {"id": "t", "name": "Mine", "sections": [{"title": "Decisions", "instruction": ""},
                                                 {"title": "Action items", "instruction": "Agreed ones."}]}


def test_owner_and_due_date_are_asked_for_in_protocol_briefs_only():
    # Asked for them, local models list a suggestion nobody answered as an agreed task.
    fake = Fake(json.dumps({"Decisions": ["Go."], "Action items": ["Ann will send the plan by Friday."]}))
    record = brief.generate_sections(fake, "Ann: hi", ctx(), TASKS)
    assert record["sections"][1] == {"title": "Action items", "items": ["Ann will send the plan by Friday."]}
    assert fake.schema["properties"]["Action items"] == brief._STR_LIST
    assert "object with task" not in fake.system


def test_task_sections_carry_owner_and_due_date(monkeypatch):
    monkeypatch.setattr(brief, "TASK_TITLES", {"action items"})
    fake = Fake(json.dumps({"Decisions": ["Go."], "Action items": [
        {"task": "Send the plan", "owner": "Ann", "due": "Friday"}, {"task": "Book", "owner": "Nobody", "due": None},
        "Call Lena", {"task": " "}, 4]}))
    record = brief.generate_sections(fake, "Ann: hi", ctx(), TASKS)
    decisions, actions = record["sections"]
    assert "tasks" not in decisions
    assert actions["tasks"] == [{"text": "Send the plan", "owner": "Ann", "due": "Friday"},
                                {"text": "Book", "owner": None, "due": None},
                                {"text": "Call Lena", "owner": None, "due": None}]
    assert actions["items"] == ["Send the plan (Ann, Friday)", "Book", "Call Lena"]
    assert fake.schema["properties"]["Decisions"] == brief._STR_LIST
    assert fake.schema["properties"]["Action items"] == brief._TASK_LIST
    assert "- Decisions\n- Action items: Agreed ones. Each entry is an object" in fake.system


def test_negation_check_reads_each_task_once():
    assert brief._bullets({"sections": [{"title": "T", "items": ["Ship"], "tasks": [{"text": "Ship"}]}]}).count("Ship") == 1


def test_only_task_templates_are_told_about_objects(monkeypatch):
    monkeypatch.setattr(brief, "TASK_TITLES", {"action items"})
    plain, tasked = Fake("{}"), Fake("{}")
    brief.generate_sections(plain, "Ann: hi", ctx(), TEMPLATE)
    brief.generate_sections(tasked, "Ann: hi", ctx(), TASKS)
    assert "the value a list of strings:\n" in plain.system
    assert "objects" not in plain.system
    assert "the value a list of strings unless the section asks for objects:\n" in tasked.system


@pytest.mark.parametrize("null", ["null", " NULL ", " ", None])
def test_the_word_null_counts_as_empty_in_protocol_briefs(null):
    raw = {"location": null, "purpose": null, "absent": [],
           "decisions": [{"decision": "Go.", "rationale": null, "status": "Final"}],
           "actions": [{"action": "Send the plan", "owner": null, "due_date": null}],
           "risks": [{"question": "Who pays?", "owner": null, "follow_up": null}],
           "next_meeting": {"date": null, "purpose": null, "expected_inputs": []}}
    no_names = brief.build_context("meeting.wav", 0, [])
    record = brief.generate(Fake(json.dumps(raw)), "hi", no_names)
    assert (record["meeting"]["location"], record["meeting"]["purpose"], record["meeting"]["absent"]) == (None, None, [])
    assert record["decisions"][0]["rationale"] == ""
    assert (record["actions"][0]["owner"], record["actions"][0]["due_date"]) == (None, None)
    assert (record["risks"][0]["owner"], record["risks"][0]["follow_up"]) == (None, None)
    assert record["next_meeting"] == {"date": None, "purpose": None, "expected_inputs": []}


def test_text_that_only_contains_null_is_kept():
    raw = {"actions": [{"action": "Fix it", "owner": "Null Island", "due_date": "Friday"}]}
    record = brief.generate(Fake(json.dumps(raw)), "hi", brief.build_context("meeting.wav", 0, []))
    assert (record["actions"][0]["owner"], record["actions"][0]["due_date"]) == ("Null Island", "Friday")


def test_a_line_that_says_null_is_kept():
    # German for zero, for example the answer to "how many open tickets".
    raw = {"Done": ["Null", " "], "Blockers": []}
    record = brief.generate_sections(Fake(json.dumps(raw)), "t", ctx("German"), TEMPLATE)
    assert record["sections"][0]["items"] == ["Null"]
