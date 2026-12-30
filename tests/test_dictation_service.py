"""The local dictation session owns audio, inference, cleanup and one result."""

from __future__ import annotations

import struct
import threading

from parello.dictation import cleanup as cleanup_module
import uuid

from parello.dictation import protocol


SESSION = "00000000-0000-4000-8000-000000000001"


def _frame(session_id=SESSION, sequence=0, samples=(0.25, -0.5, 0.125)):
    return (
        uuid.UUID(session_id).bytes
        + struct.pack("<Q", sequence)
        + struct.pack(f"<{len(samples)}f", *samples)
    )


def test_stop_emits_one_bounded_protocol_result_after_partial_and_cleanup(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": True})
    service.feed(_frame())
    assert fake_service.wait_for_event("partial")
    service.stop(SESSION)
    service.stop(SESSION)

    events = fake_service.events
    assert [event["type"] for event in events] == [
        "loading", "ready", "partial", "transcribing", "cleaning", "result",
    ]
    assert [event["seq"] for event in events] == list(range(6))
    assert events[-1]["payload"]["raw_text"] == "hello world"
    assert events[-1]["payload"]["final_text"] == "HELLO WORLD"
    assert events[-1]["payload"]["cleanup_status"] == "completed"
    assert fake_service.history[0]["raw_text"] == "hello world"
    assert fake_service.coordinator.held is False


def test_stop_before_first_audio_frame_cancels_without_error(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})

    service.stop(SESSION)

    assert [event["type"] for event in fake_service.events] == ["loading", "ready", "cancelled"]
    assert fake_service.history == []
    assert fake_service.stt.cancel_calls == [SESSION]
    assert service._current() is None
    assert fake_service.coordinator.held is False


def test_repeated_cancel_releases_inference_once(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})

    service.cancel(SESSION)
    service.cancel(SESSION)

    assert fake_service.stt.cancel_calls == [SESSION]
    assert fake_service.coordinator.release_count == 1
    assert fake_service.coordinator.held is False
    assert fake_service.history == []


def test_empty_recognition_reports_no_speech_without_saving_history(fake_service):
    service = fake_service.service
    fake_service.stt.finished = {**fake_service.stt.finished, "raw_text": ""}
    service.start(SESSION, {"language": "en", "cleanup": False})
    service.feed(_frame())
    assert fake_service.wait_for_event("partial")

    service.stop(SESSION)

    assert fake_service.events[-1]["type"] == "error"
    assert fake_service.events[-1]["payload"] == {
        "code": "no_speech",
        "message": "No speech was recognized. Check the selected microphone and try again.",
    }
    assert "result" not in [event["type"] for event in fake_service.events]
    assert fake_service.history == []
    assert service._current() is None
    assert fake_service.coordinator.held is False


def test_stt_stream_lifecycle_stays_on_one_thread(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})
    service.feed(_frame())
    assert fake_service.wait_for_event("partial")
    service.stop(SESSION)

    stt_threads = fake_service.stt.method_thread_ids
    assert stt_threads["prepare"] == stt_threads["begin"] == stt_threads["feed"] == stt_threads["finish"]


def test_cancelled_generation_never_emits_a_late_result(fake_service):
    service = fake_service.service
    fake_service.stt.finish_gate = threading.Event()
    service.start(SESSION, {"language": "en", "cleanup": True})
    service.feed(_frame())

    stopping = threading.Thread(target=service.stop, args=(SESSION,))
    stopping.start()
    assert fake_service.stt.finish_entered.wait(2)
    service.cancel(SESSION)
    fake_service.deliver_stt_result("stale words")
    stopping.join(2)

    assert not stopping.is_alive()
    assert [event["type"] for event in fake_service.events].count("result") == 0
    assert [event["type"] for event in fake_service.events][-1] == "cancelled"
    assert fake_service.coordinator.held is False


def test_cancel_during_blocked_feed_discards_partial_and_releases_inference(fake_service):
    service = fake_service.service
    fake_service.stt.feed_gate = threading.Event()
    service.start(SESSION, {"language": "en", "cleanup": False})
    service.feed(_frame())
    assert fake_service.stt.feed_entered.wait(2)
    session = service._current()
    assert session is not None

    cancelling = threading.Thread(target=service.cancel, args=(SESSION,))
    cancelling.start()
    try:
        assert session.cancel_event.wait(2)
    finally:
        fake_service.stt.feed_gate.set()
        cancelling.join(2)

    assert not cancelling.is_alive()
    assert [event["type"] for event in fake_service.events].count("partial") == 0
    assert [event["type"] for event in fake_service.events].count("result") == 0
    assert fake_service.stt.cancel_calls == [SESSION]
    assert fake_service.coordinator.lease_released.wait(2)
    assert fake_service.history == []
    assert fake_service.coordinator.held is False
    threads = fake_service.stt.method_thread_ids
    assert threads["prepare"][0] == threads["begin"][0] == threads["feed"][0] == threads["cancel"][0]


def test_cleanup_exception_preserves_raw_text_and_marks_cleanup_failed(fake_service):
    fake_service.service.cleanup = lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError())
    fake_service.service.start(SESSION, {"language": "en", "cleanup": True})
    fake_service.service.feed(_frame())
    assert fake_service.wait_for_event("partial")
    fake_service.service.stop(SESSION)

    result = fake_service.events[-1]["payload"]
    assert fake_service.events[-1]["type"] == "result"
    assert result["raw_text"] == "hello world"
    assert result["final_text"] == "hello world"
    assert result["cleanup_status"] == "failed"
    assert result["cleanup_warning"]


def test_exact_snippet_bypasses_cleanup_and_other_expansions(fake_service, tmp_path):
    from parello.api.stores.dictionary import DictionaryStore
    from parello.api.stores.snippets import SnippetStore

    body = "Hi, k8s team.\n\nPlease visit https://example.invalid\n"
    snippets = SnippetStore(tmp_path / "snippets.json")
    snippets.add("my email", body)
    dictionary = DictionaryStore(None)
    dictionary.add("k8s", "Kubernetes")
    cleanup_calls = []

    def cleanup(*args, **kwargs):
        cleanup_calls.append(args[0])
        return type("Result", (), {"text": "CLEANED", "applied": True})()

    fake_service.service.snippets = snippets
    fake_service.service.dictionary = dictionary
    fake_service.service.cleanup = cleanup
    fake_service.deliver_stt_result("My email.")
    fake_service.service.start(SESSION, {"language": "en", "cleanup": True})
    fake_service.service.feed(_frame())
    assert fake_service.wait_for_event("partial")

    fake_service.service.stop(SESSION)

    result = fake_service.events[-1]["payload"]
    assert result["raw_text"] == "My email."
    assert result["final_text"] == body
    assert result["snippet_matched"] is True
    assert result["cleanup_status"] == "skipped"
    assert "cleaning" not in [event["type"] for event in fake_service.events]
    assert cleanup_calls == []
    assert fake_service.history[-1]["final_text"] == body


def test_exact_empty_snippet_emits_empty_final_text_without_falling_back(fake_service, tmp_path):
    from parello.api.stores.snippets import SnippetStore

    snippets = SnippetStore(tmp_path / "snippets.json")
    snippets.add("suppress this phrase", "")
    fake_service.service.snippets = snippets
    fake_service.deliver_stt_result("Suppress this phrase.")
    fake_service.service.start(SESSION, {"language": "en", "cleanup": False})
    fake_service.service.feed(_frame())
    assert fake_service.wait_for_event("partial")

    fake_service.service.stop(SESSION)

    result = fake_service.events[-1]["payload"]
    assert result["raw_text"] == "Suppress this phrase."
    assert result["final_text"] == ""
    assert result["snippet_matched"] is True


def test_cancelled_exact_snippet_never_emits_result_or_saves_history(fake_service, tmp_path):
    from parello.api.stores.snippets import SnippetStore

    snippets = SnippetStore(tmp_path / "snippets.json")
    snippets.add("my email", "address@example.invalid")
    fake_service.service.snippets = snippets
    fake_service.deliver_stt_result("My email.")

    fake_service.service.start(SESSION, {"language": "en", "cleanup": False})
    fake_service.service.feed(_frame())
    assert fake_service.wait_for_event("partial")
    fake_service.service.cancel(SESSION)

    assert [event["type"] for event in fake_service.events][-1] == "cancelled"
    assert "result" not in [event["type"] for event in fake_service.events]
    assert fake_service.history == []


def test_cancel_during_prepare_does_not_begin_a_later_capture(fake_service):
    service = fake_service.service
    fake_service.stt.prepare_gate = threading.Event()
    starting = threading.Thread(
        target=service.start,
        args=(SESSION, {"language": "en", "cleanup": False}),
    )
    starting.start()
    assert fake_service.stt.prepare_entered.wait(2)

    service.cancel(SESSION)
    fake_service.stt.prepare_gate.set()
    starting.join(2)

    assert not starting.is_alive()
    assert fake_service.stt.begin_calls == []
    assert [event["type"] for event in fake_service.events] == ["loading", "cancelled"]
    assert fake_service.coordinator.held is False


def test_failure_during_prepare_releases_the_lease_when_loading_returns(fake_service):
    service = fake_service.service
    fake_service.stt.prepare_gate = threading.Event()
    starting = threading.Thread(
        target=service.start,
        args=(SESSION, {"language": "en", "cleanup": False}),
    )
    starting.start()
    assert fake_service.stt.prepare_entered.wait(2)

    service.fail(SESSION, "transport_failed", "The transport rejected this session.")
    fake_service.stt.prepare_gate.set()
    starting.join(2)

    assert not starting.is_alive()
    assert service._current() is None
    assert fake_service.coordinator.held is False
    assert [event["type"] for event in fake_service.events] == ["loading", "error"]


def test_audio_from_another_session_fails_closed_and_releases_inference(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})

    try:
        service.feed(_frame("00000000-0000-4000-8000-000000000002"))
    except protocol.DictationProtocolError as error:
        assert error.code == "session_mismatch"
    else:
        raise AssertionError("a frame from another session must be rejected")

    assert fake_service.events[-1]["type"] == "error"
    assert fake_service.coordinator.held is False


def test_profile_rejects_caller_selected_backends_and_urls(fake_service):
    for profile in (
        {"language": "en", "backend": "parakeet"},
        {"language": "en", "ollama_url": "http://127.0.0.1:11434"},
    ):
        try:
            fake_service.service.start(SESSION, profile)
        except protocol.DictationProtocolError as error:
            assert error.code == "invalid_profile"
        else:
            raise AssertionError("profiles must not choose model backends or endpoints")


def test_duration_cap_finalizes_all_audio_accepted_before_the_cap(fake_service, monkeypatch):
    monkeypatch.setattr(protocol, "MAX_SESSION_SAMPLES", 4)
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})
    service.feed(_frame(sequence=0, samples=(0.1, 0.2, 0.3, 0.4)))

    # Capture auto-finalizes as soon as the accepted prefix reaches the cap.
    assert fake_service.stt.feed_calls == [(SESSION, (0.10000000149011612,
                                                       0.20000000298023224,
                                                       0.30000001192092896,
                                                       0.4000000059604645))]
    assert fake_service.events[-1]["type"] == "result"
    assert fake_service.events[-1]["payload"]["timing_ms"]["total"] == 0


def test_queue_overflow_fails_closed_and_discards_the_queued_audio(fake_service):
    fake_service.stt.feed_gate = threading.Event()
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})
    full_second = (0.1,) * protocol.MAX_SAMPLES_PER_FRAME
    service.feed(_frame(sequence=0, samples=full_second))
    assert fake_service.stt.feed_entered.wait(2)

    for sequence in range(1, 5):
        service.feed(_frame(sequence=sequence, samples=full_second))

    raised = []

    def overflow():
        try:
            service.feed(_frame(sequence=5, samples=(0.2,)))
        except protocol.DictationProtocolError as error:
            raised.append(error.code)

    overflowing = threading.Thread(target=overflow)
    overflowing.start()
    assert fake_service.wait_for_event("error")
    fake_service.stt.feed_gate.set()
    overflowing.join(2)

    assert not overflowing.is_alive()
    assert raised == ["audio_queue_overflow"]
    assert fake_service.events[-1]["type"] == "error"
    assert fake_service.events[-1]["payload"]["code"] == "audio_queue_overflow"
    assert fake_service.coordinator.held is False


def test_completed_service_can_start_a_new_owned_session(fake_service):
    service = fake_service.service
    service.start(SESSION, {"language": "en", "cleanup": False})
    service.feed(_frame())
    service.stop(SESSION)

    next_session = "00000000-0000-4000-8000-000000000002"
    service.start(next_session, {"language": "de", "cleanup": False})
    service.cancel(next_session)

    assert [event["session_id"] for event in fake_service.events if event["type"] == "ready"] == [
        SESSION, next_session,
    ]


def _background(fake_service, cleanup_gate=None):
    """Wire a saved-history sink and a recording update sink; optionally block cleanup."""
    service = fake_service.service
    updates, updated, cancelled_seen = [], threading.Event(), []
    inner = fake_service.cleanup

    def cleanup(raw_text, language, prompt, **kwargs):
        if cleanup_gate is not None:
            cleanup_gate.wait(2)
        cancelled_seen.append(fake_service.coordinator.held)
        return inner(raw_text, language, prompt, **kwargs)

    def update(history_id, **fields):
        updates.append((history_id, fields))
        updated.set()

    service.cleanup = cleanup
    service.history_sink = lambda record: fake_service.history.append(record) or "history-1"
    service.history_update = update
    return updates, updated, cancelled_seen


def _dictate(fake_service, session=SESSION, **profile):
    service = fake_service.service
    service.start(session, {"language": "en", "cleanup": True, **profile})
    service.feed(_frame(session))
    service.stop(session)


def test_result_is_emitted_before_background_cleanup_runs_and_updates_history(fake_service):
    gate = threading.Event()
    updates, updated, _ = _background(fake_service, gate)
    _dictate(fake_service)

    types = [event["type"] for event in fake_service.events]
    assert "cleaning" not in types and types[-1] == "result"
    payload = fake_service.events[-1]["payload"]
    assert payload["final_text"] == "hello world"
    assert payload["cleanup_status"] == "pending"
    assert payload["history_id"] == "history-1"
    assert fake_service.history[0]["cleanup_status"] == "pending"
    assert updates == []

    gate.set()
    assert updated.wait(2)
    history_id, fields = updates[0]
    assert history_id == "history-1"
    assert fields["final_text"] == "HELLO WORLD" and fields["cleanup_status"] == "completed"


def test_background_cleanup_never_holds_the_inference_lease(fake_service):
    gate = threading.Event()
    updates, updated, held_during_cleanup = _background(fake_service, gate)
    _dictate(fake_service)
    gate.set()
    assert updated.wait(2)
    assert held_during_cleanup == [False]


def test_new_session_cancels_background_cleanup_and_leaves_record_retryable(fake_service):
    gate = threading.Event()
    updates, updated, _ = _background(fake_service, gate)
    _dictate(fake_service)

    fake_service.service.start("00000000-0000-4000-8000-000000000002", {"language": "en", "cleanup": True})
    gate.set()
    assert updated.wait(2)
    _, fields = updates[0]
    assert fields["cleanup_status"] == "skipped"
    assert fields["final_text"] == "hello world"
    assert fields["cleanup_warning"] == "Cleanup was interrupted. Your original text is safe."
    fake_service.service.cancel("00000000-0000-4000-8000-000000000002")


def test_explicit_transform_still_cleans_before_insertion(fake_service):
    updates, _, _ = _background(fake_service)
    _dictate(fake_service, transform="Make it formal.")

    assert [event["type"] for event in fake_service.events][-2:] == ["cleaning", "result"]
    payload = fake_service.events[-1]["payload"]
    assert payload["final_text"] == "HELLO WORLD" and payload["cleanup_status"] == "completed"
    assert updates == []


def test_minimal_cleanup_transform_prompt_is_still_background(fake_service):
    updates, updated, _ = _background(fake_service)
    _dictate(fake_service, transform="Minimal prompt", preserve_numbers=True)

    assert fake_service.events[-1]["payload"]["cleanup_status"] == "pending"
    assert updated.wait(2)


def test_disabled_history_skips_background_cleanup(fake_service):
    updates, _, _ = _background(fake_service)
    fake_service.service.history_sink = lambda record: None
    _dictate(fake_service)

    assert fake_service.events[-1]["payload"]["cleanup_status"] == "skipped"
    assert updates == []


def test_setup_practice_is_never_saved_or_polished(fake_service):
    """Setup's "Try it" promises nothing is pasted or saved."""
    updates, _, _ = _background(fake_service)
    saved = []
    fake_service.service.history_sink = lambda record: saved.append(record) or "h1"
    _dictate(fake_service, practice=True)

    payload = fake_service.events[-1]["payload"]
    assert fake_service.events[-1]["type"] == "result"
    assert payload["final_text"] == "hello world"
    assert payload["history_status"] == "disabled"
    assert payload["cleanup_status"] == "skipped"
    assert saved == [] and updates == []


def test_practice_flag_must_be_boolean(fake_service):
    import pytest
    from parello.dictation import protocol
    with pytest.raises(protocol.DictationProtocolError):
        fake_service.service.validate_profile({"practice": "yes"})


def test_polished_cleans_before_insertion_and_records_mode(fake_service):
    updates, _, _ = _background(fake_service)
    seen = {}
    inner = fake_service.service.cleanup

    def cleanup(raw, language, prompt, **kwargs):
        seen.update(kwargs)
        return inner(raw, language, prompt, **kwargs)

    fake_service.service.cleanup = cleanup
    _dictate(fake_service, polished=True)

    assert [event["type"] for event in fake_service.events][-2:] == ["cleaning", "result"]
    payload = fake_service.events[-1]["payload"]
    assert payload["final_text"] == "HELLO WORLD" and payload["cleanup_status"] == "completed"
    assert seen["mode"] == "polished" and updates == []
    assert fake_service.history[0]["cleanup_mode"] == "polished"


def test_polished_rejection_inserts_raw_and_records_reason(fake_service):
    _background(fake_service)

    def cleanup(raw, language, prompt, **kwargs):
        return cleanup_module.CleanupResult(raw, False, "Polished cleanup changed a number; original text kept.", "m")

    fake_service.service.cleanup = cleanup
    _dictate(fake_service, polished=True)

    payload = fake_service.events[-1]["payload"]
    assert payload["final_text"] == "hello world" and payload["cleanup_status"] == "failed"
    assert "changed a number" in payload["cleanup_warning"]
    assert "changed a number" in fake_service.history[0]["cleanup_warning"]


def test_polished_warms_the_cleanup_model_when_dictation_starts(fake_service):
    warmed = threading.Event()
    calls = []
    fake_service.service.warm_cleanup = lambda model: (calls.append(model), warmed.set())
    _dictate(fake_service)
    assert calls == []  # only Polished cleans before insertion, so only it is worth warming
    _dictate(fake_service, session="00000000-0000-4000-8000-000000000099", polished=True)
    assert warmed.wait(2) and len(calls) == 1
