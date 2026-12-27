"""Versioned local preferences for native dictation and retention."""

from __future__ import annotations

import json

import pytest

from parello.api.stores.dictation_prefs import DictationPrefs
from parello.api.stores.prefs import Prefs


def test_defaults_keep_transcripts_local_and_audio_retention_off(tmp_path):
    prefs = DictationPrefs(tmp_path / "dictation-prefs.json")

    assert prefs.get() == {
        "version": 1,
        "setup_version": 0,
        "setup_skipped": False,
        "history_enabled": True,
        "audio_retention": "never",
        "language": "auto",
        "stt_profile": "fast",
        "dictation_model": "",
        "cleanup_mode": "off",
        "cleanup_enabled": False,
        "local_model": "qwen3.5:4b",
    }


def test_partial_updates_preserve_other_preferences_across_restart(tmp_path):
    path = tmp_path / "dictation-prefs.json"
    prefs = DictationPrefs(path)

    changed = prefs.update({"history_enabled": False, "language": "de"})
    reloaded = DictationPrefs(path)

    assert changed["history_enabled"] is False
    assert changed["language"] == "de"
    assert changed["audio_retention"] == "never"
    assert reloaded.get() == changed


def test_setup_completion_and_explicit_skip_are_persisted(tmp_path):
    path = tmp_path / "dictation-prefs.json"
    prefs = DictationPrefs(path)

    skipped = prefs.update({"setup_version": 1, "setup_skipped": True})
    reloaded = DictationPrefs(path)

    assert skipped["setup_version"] == 1
    assert reloaded.get()["setup_skipped"] is True


def test_setup_version_rejects_unknown_versions_and_non_boolean_skip(tmp_path):
    prefs = DictationPrefs(tmp_path / "dictation-prefs.json")

    with pytest.raises(ValueError, match="setup_version"):
        prefs.update({"setup_version": 2})
    with pytest.raises(ValueError, match="setup_skipped"):
        prefs.update({"setup_skipped": 1})


@pytest.mark.parametrize("setup_version", [1.0, [], {}])
def test_setup_version_rejects_non_integer_values(tmp_path, setup_version):
    prefs = DictationPrefs(tmp_path / "dictation-prefs.json")

    with pytest.raises(ValueError, match="setup_version"):
        prefs.update({"setup_version": setup_version})


def test_audio_retention_cannot_be_enabled_until_audio_persistence_exists(tmp_path):
    prefs = DictationPrefs(tmp_path / "dictation-prefs.json")

    with pytest.raises(ValueError, match="Audio retention is not available"):
        prefs.update({"audio_retention": "keep_30_days"})


def test_unknown_dictation_keys_do_not_change_existing_job_settings(tmp_path):
    job_path = tmp_path / "settings.json"
    job_path.write_text(json.dumps({"language": "de", "timestamps": True}), encoding="utf-8")
    dictation_path = tmp_path / "dictation-prefs.json"
    dictation_path.write_text(json.dumps({"version": 1, "future_option": "keep"}), encoding="utf-8")

    DictationPrefs(dictation_path).update({"cleanup_enabled": False})

    assert Prefs(job_path).get()["language"] == "de"
    assert Prefs(job_path).get()["timestamps"] is True


def test_newer_preference_version_is_never_overwritten(tmp_path):
    path = tmp_path / "dictation-prefs.json"
    future = {"version": 2, "history_enabled": False, "future_option": {"keep": True}}
    path.write_text(json.dumps(future), encoding="utf-8")
    prefs = DictationPrefs(path)

    with pytest.raises(ValueError, match="newer Parello version"):
        prefs.update({"history_enabled": True})

    assert json.loads(path.read_text(encoding="utf-8")) == future


def test_http_preferences_allow_user_choice_but_reject_unimplemented_retention(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client

    saved = client.post("/api/dictation-preferences", json={"history_enabled": False})
    rejected = client.post("/api/dictation-preferences", json={"audio_retention": "keep_30_days"})

    assert saved.status_code == 200
    assert saved.json()["history_enabled"] is False
    assert rejected.status_code == 400
    assert client.get("/api/dictation-preferences").json()["audio_retention"] == "never"


def test_recording_consent_aids_default_on_and_round_trip(tmp_path):
    path = tmp_path / "settings.json"
    # A settings file from before the consent aids has neither key.
    path.write_text(json.dumps({"language": "de"}), encoding="utf-8")
    prefs = Prefs(path)
    assert prefs.get()["recording_reminder"] is True
    assert prefs.get()["recording_indicator"] is True

    prefs.set({**prefs.get(), "recording_reminder": False})
    reloaded = Prefs(path).get()
    assert reloaded["recording_reminder"] is False
    assert reloaded["recording_indicator"] is True
    assert Prefs(None).get()["recording_reminder"] is True


def test_meeting_suggestion_defaults_on_and_round_trips(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"language": "de", "meeting_suggestion": "yes"}), encoding="utf-8")
    prefs = Prefs(path)
    assert prefs.get()["meeting_suggestion"] is True
    prefs.set({**prefs.get(), "meeting_suggestion": False})
    assert Prefs(path).get()["meeting_suggestion"] is False


def test_speaker_labels_hint_defaults_on_and_round_trips(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"language": "de", "speaker_labels_hint": "no"}), encoding="utf-8")
    prefs = Prefs(path)
    assert prefs.get()["speaker_labels_hint"] is True
    prefs.set({**prefs.get(), "speaker_labels_hint": False})
    assert Prefs(path).get()["speaker_labels_hint"] is False


def test_cleanup_mode_migrates_from_the_old_boolean_and_stays_in_sync(tmp_path):
    for stored, mode in ((False, "off"), (True, "minimal")):
        path = tmp_path / f"{stored}.json"
        path.write_text(json.dumps({"version": 1, "cleanup_enabled": stored}))
        assert DictationPrefs(path).get()["cleanup_mode"] == mode
    legacy = tmp_path / "missing.json"
    legacy.write_text(json.dumps({"version": 1}))
    assert DictationPrefs(legacy).get()["cleanup_mode"] == "off"

    prefs = DictationPrefs(tmp_path / "new.json")
    assert prefs.update({"cleanup_mode": "polished"})["cleanup_enabled"] is True
    assert prefs.update({"cleanup_enabled": True})["cleanup_mode"] == "polished"  # keeps a non-off mode
    assert prefs.update({"cleanup_enabled": False})["cleanup_mode"] == "off"
    assert prefs.update({"cleanup_enabled": True})["cleanup_mode"] == "minimal"
    assert json.loads((tmp_path / "new.json").read_text())["cleanup_enabled"] is True
    with pytest.raises(ValueError, match="cleanup_mode"):
        prefs.update({"cleanup_mode": "loud"})


def test_quiet_stop_defaults_to_stop_and_rejects_bad_values(tmp_path):
    path = tmp_path / "prefs.json"
    path.write_text(json.dumps({"quiet_stop": "never"}), encoding="utf-8")
    prefs = Prefs(path)
    assert prefs.get()["quiet_stop"] == "stop"
    for value in ("ask", "off"):
        prefs.set({**prefs.get(), "quiet_stop": value})
        assert Prefs(path).get()["quiet_stop"] == value


def test_meeting_sources_default_to_the_microphone_and_survive_a_restart(tmp_path):
    path = tmp_path / "prefs.json"
    prefs = Prefs(path)
    assert prefs.get()["meeting_sources"] == ["microphone"]
    for value in (["system"], ["microphone", "system"], ["microphone"]):
        prefs.set({**prefs.get(), "meeting_sources": value})
        assert Prefs(path).get()["meeting_sources"] == value


@pytest.mark.parametrize("raw, saved", [
    ("both", ["microphone"]), ([], ["microphone"]), (["speaker"], ["microphone"]),
    ([1, {"a": 1}], ["microphone"]), (None, ["microphone"]),
    (["system", "microphone", "system", "x"], ["microphone", "system"]),
])
def test_bad_meeting_sources_in_the_file_are_cleaned(tmp_path, raw, saved):
    path = tmp_path / "prefs.json"
    path.write_text(json.dumps({"meeting_sources": raw}), encoding="utf-8")
    assert Prefs(path).get()["meeting_sources"] == saved
