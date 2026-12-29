import importlib
import multiprocessing
import os
import threading
import time
from pathlib import Path

import pytest

from parello import jobs


def _inference_module():
    return importlib.import_module("parello.core.inference")


def _hold_inference_lock(lock_path: str, owner: str, acquired, release):
    module = _inference_module()
    with module.InferenceCoordinator(lock_path=Path(lock_path)).try_acquire(owner):
        acquired.set()
        release.wait(10)


def _hold_duplicated_lock(fd, acquired, release, released):
    try:
        acquired.set()
        release.wait(10)
    finally:
        os.close(fd)
        released.set()


def _try_acquire_after_abandoning_worker_handle(lock_path, outcome):
    module = _inference_module()
    coordinator = module.InferenceCoordinator(lock_path=Path(lock_path))
    lease = coordinator.try_acquire("live")
    lease.duplicate_handle()
    lease.release()
    try:
        with coordinator.try_acquire("file"):
            outcome.put("acquired")
    except module.BusyError:
        outcome.put("busy")


def _crash_parent_with_lock_worker(lock_path, worker_acquired, release_worker, worker_released):
    context = multiprocessing.get_context("spawn")
    lease = _inference_module().InferenceCoordinator(lock_path=Path(lock_path)).try_acquire("file")
    worker = context.Process(
        target=_hold_duplicated_lock,
        args=(lease.duplicate_handle(), worker_acquired, release_worker, worker_released),
    )
    worker.start()
    if not worker_acquired.wait(5):
        return
    while True:
        time.sleep(1)


def test_inference_coordinator_exposes_the_shared_lock_contract():
    module = _inference_module()

    assert hasattr(module, "InferenceCoordinator")
    assert hasattr(module, "BusyError")


def test_competing_in_process_owners_get_the_current_owner_kind(tmp_path):
    module = _inference_module()
    lock_path = tmp_path / "inference.lock"
    first = module.InferenceCoordinator(lock_path=lock_path)
    second = module.InferenceCoordinator(lock_path=lock_path)

    lease = first.try_acquire("live")
    try:
        with pytest.raises(module.BusyError) as caught:
            second.try_acquire("file")

        assert caught.value.owner == "live"
        assert str(caught.value) == "A recording is running. Try again when it is finished."
        assert lock_path.read_text(encoding="ascii") == "live"
    finally:
        lease.release()
        lease.release()

    with second.try_acquire("file"):
        pass


def test_owner_metadata_rejects_values_that_could_contain_private_text(tmp_path):
    module = _inference_module()
    coordinator = module.InferenceCoordinator(lock_path=tmp_path / "inference.lock")

    with pytest.raises(ValueError, match="owner kind"):
        coordinator.try_acquire("dictation: transcript secret")


def test_os_lock_excludes_a_second_process_and_releases_after_exit(tmp_path):
    module = _inference_module()
    context = multiprocessing.get_context("spawn")
    acquired, release = context.Event(), context.Event()
    lock_path = tmp_path / "inference.lock"
    process = context.Process(
        target=_hold_inference_lock,
        args=(str(lock_path), "transcribe", acquired, release),
    )
    process.start()
    try:
        assert acquired.wait(5), "holder process did not acquire the lock"
        with pytest.raises(module.BusyError) as caught:
            module.InferenceCoordinator(lock_path=lock_path).try_acquire("dictation")
        assert caught.value.owner == "transcribe"
    finally:
        release.set()
        process.join(5)
        if process.is_alive():
            process.kill()
            process.join(5)

    assert process.exitcode == 0
    with module.InferenceCoordinator(lock_path=lock_path).try_acquire("file"):
        pass


def test_unclaimed_worker_handle_does_not_keep_released_lock_busy(tmp_path):
    """A worker that dies before reading its startup args must not strand the OS lock."""
    context = multiprocessing.get_context("spawn")
    outcome = context.Queue()
    process = context.Process(
        target=_try_acquire_after_abandoning_worker_handle,
        args=(str(tmp_path / "inference.lock"), outcome),
    )
    process.start()
    process.join(5)
    if process.is_alive():
        process.kill()
        process.join(5)

    assert process.exitcode == 0
    assert outcome.get(timeout=1) == "acquired"


def test_os_lock_is_released_when_the_holder_process_is_killed(tmp_path):
    module = _inference_module()
    context = multiprocessing.get_context("spawn")
    acquired, release = context.Event(), context.Event()
    lock_path = tmp_path / "inference.lock"
    process = context.Process(
        target=_hold_inference_lock,
        args=(str(lock_path), "diarize", acquired, release),
    )
    process.start()
    assert acquired.wait(5), "holder process did not acquire the lock"

    process.kill()
    process.join(5)

    assert not process.is_alive()
    with module.InferenceCoordinator(lock_path=lock_path).try_acquire("file"):
        pass


def test_orphaned_inference_child_keeps_lock_after_its_parent_is_killed(tmp_path):
    module = _inference_module()
    context = multiprocessing.get_context("spawn")
    worker_acquired, release_worker, worker_released = (
        context.Event(), context.Event(), context.Event()
    )
    lock_path = tmp_path / "inference.lock"
    parent = context.Process(
        target=_crash_parent_with_lock_worker,
        args=(str(lock_path), worker_acquired, release_worker, worker_released),
    )
    parent.start()

    try:
        assert worker_acquired.wait(5), "inference child did not receive the lease"
        parent.kill()
        parent.join(5)
        assert not parent.is_alive()

        with pytest.raises(module.BusyError) as caught:
            module.InferenceCoordinator(lock_path=lock_path).try_acquire("dictation")
        assert caught.value.owner == "file"
    finally:
        release_worker.set()

    assert worker_released.wait(5), "orphaned child did not close its lease handle"
    with module.InferenceCoordinator(lock_path=lock_path).try_acquire("file"):
        pass


def test_failed_job_child_start_does_not_leak_a_duplicate_lock_handle(tmp_path, monkeypatch):
    module = _inference_module()
    from parello.jobs import store as store_module

    coordinator = module.InferenceCoordinator(lock_path=tmp_path / "inference.lock")

    class UnstartableProcess:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            raise RuntimeError("synthetic spawn failure")

    class FakeContext:
        @staticmethod
        def Queue():
            return object()

        @staticmethod
        def Process(*args, **kwargs):
            return UnstartableProcess()

    monkeypatch.setattr(store_module.mp, "get_context", lambda _method: FakeContext())
    store = jobs.JobStore(tmp_path / "out", tmp_path / "in", inference_coordinator=coordinator)
    job = jobs.new_job(source=tmp_path / "in" / "audio.wav", filename="audio.wav",
                       mode="transcribe", language="en")
    lease = coordinator.try_acquire("file")

    with pytest.raises(RuntimeError, match="synthetic spawn failure"):
        store._start_child(job, lease)

    lease.release()
    with coordinator.try_acquire("brief"):
        pass


def test_job_store_waits_for_the_lease_then_preserves_fifo_and_releases_after_failure(
    tmp_path, monkeypatch
):
    module = _inference_module()
    coordinator = module.InferenceCoordinator(lock_path=tmp_path / "inference.lock")
    blocker = coordinator.try_acquire("dictation")
    store = jobs.JobStore(
        output_root=tmp_path / "out",
        input_root=tmp_path / "in",
        state_file=tmp_path / "jobs.json",
        inference_coordinator=coordinator,
    )
    ran = []
    finished = threading.Event()

    def fake_execute(job, *_args):
        ran.append(job.id)
        if job.id == first.id:
            raise RuntimeError("synthetic worker failure")
        job.status = "done"
        finished.set()

    monkeypatch.setattr(store, "_execute", fake_execute)
    first = jobs.new_job(source=tmp_path / "in" / "one.wav", filename="one.wav",
                         mode="transcribe", language="en")
    second = jobs.new_job(source=tmp_path / "in" / "two.wav", filename="two.wav",
                          mode="transcribe", language="en")
    store.submit(first)
    store.submit(second)

    try:
        time.sleep(0.15)
        assert ran == []
    finally:
        blocker.release()

    assert finished.wait(5), "queued work did not resume after the lease was released"
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            released_lease = coordinator.try_acquire("brief")
            break
        except module.BusyError:
            time.sleep(0.01)
    else:
        pytest.fail("job did not release the inference lease")

    assert ran == [first.id, second.id]
    assert first.status == "error"
    assert second.status == "done"
    released_lease.release()


def test_cancelled_queued_job_does_not_hold_up_following_work(tmp_path, monkeypatch):
    module = _inference_module()
    coordinator = module.InferenceCoordinator(lock_path=tmp_path / "inference.lock")
    blocker = coordinator.try_acquire("live")
    store = jobs.JobStore(
        output_root=tmp_path / "out",
        input_root=tmp_path / "in",
        inference_coordinator=coordinator,
    )
    ran = []
    finished = threading.Event()

    def fake_execute(job, *_args):
        ran.append(job.id)
        job.status = "done"
        finished.set()

    monkeypatch.setattr(store, "_execute", fake_execute)
    cancelled = jobs.new_job(source=tmp_path / "in" / "cancelled.wav", filename="cancelled.wav",
                             mode="transcribe", language="en")
    following = jobs.new_job(source=tmp_path / "in" / "following.wav", filename="following.wav",
                             mode="transcribe", language="en")
    store.submit(cancelled)
    store.submit(following)
    time.sleep(0.15)

    try:
        assert store.cancel(cancelled.id)
    finally:
        blocker.release()

    assert finished.wait(5), "following work did not resume after cancellation"
    assert cancelled.status == "cancelled"
    assert ran == [following.id]


@pytest.mark.skipif(os.uname().sysname != "Darwin", reason="caffeinate is a macOS tool")
def test_a_lease_keeps_the_mac_awake_only_while_it_is_held(tmp_path):
    lease = _inference_module().InferenceCoordinator(tmp_path / "inference.lock").try_acquire("file")
    awake = lease._awake
    assert awake is not None and awake.poll() is None
    assert awake.args[:2] == ["/usr/bin/caffeinate", "-i"]
    lease.release()
    assert awake.poll() is not None


def test_only_heavy_work_asks_dictation_to_make_room(tmp_path):
    coordinator = _inference_module().InferenceCoordinator(tmp_path / "inference.lock")
    asked = []
    coordinator.make_room = lambda: asked.append(True)
    coordinator.try_acquire("dictation").release()
    coordinator.try_acquire("polish").release()
    assert asked == []
    coordinator.try_acquire("file").release()
    coordinator.try_acquire("live").release()
    coordinator.try_acquire("brief").release()
    assert len(asked) == 3
