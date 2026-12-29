"""The child process that actually runs a job.

Spawned per job by `store.JobStore`, for two reasons. It makes cancellation
real: a model call is a single blocking C extension that no cooperative flag
can interrupt, but a process can be terminated. And it isolates crashes -- a
segfault in a Metal kernel kills one job instead of taking the server and the
whole queue with it. The child streams log lines and stage changes back to the
parent over a `multiprocessing.Queue`; it never touches `Job` or `JobStore`.
"""

from __future__ import annotations

import contextlib
import errno
import json
import logging
import os
import shutil
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

log = logging.getLogger(__name__)

CACHE_POLL = 2.0
SPEECH_CHECKPOINT = Path(".recovery/speech.json")
SPEAKER_SUFFIXES = (".rttm", ".speakers.json", ".diarized.txt", ".diarized.srt", ".diarized.json")
# ---------------------------------------------------------------------------
# the child process
# ---------------------------------------------------------------------------

class _QueueLogHandler(logging.Handler):
    """Ship formatted log lines to the parent. Formatted, not pickled records,
    so nothing in a record's args can break the transport. No timestamp of its
    own -- the parent re-logs each line through its own logger, which stamps
    one already, and this line still also lands in `job.log` for the record."""

    def __init__(self, q):
        super().__init__(logging.INFO)
        self.q = q
        self.setFormatter(logging.Formatter("%(message)s"))

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self.q.put(("log", self.format(record)))
        except Exception:
            pass


def _child_main(spec: dict, q, inference_lock=None) -> None:
    """Entry point for the worker subprocess. Must stay importable for spawn."""
    # The parent serializes a deferred descriptor transfer during Process.start;
    # its reducer detaches the handle before this target is called.
    lock_fd = inference_lock
    package_log = logging.getLogger("parello")
    package_log.setLevel(logging.INFO)
    package_log.handlers.clear()
    package_log.propagate = False
    package_log.addHandler(_QueueLogHandler(q))

    try:
        q.put(("done", _do_work(spec, q)))
    except Exception as exc:
        if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
            from ..core.model_preparation import DISK_FULL

            log.warning("Job failed: the disk is full.", exc_info=True)
            q.put(("error", DISK_FULL))
        else:
            logging.getLogger(__name__).debug("Job failed", exc_info=True)
            q.put(("error", str(exc) or exc.__class__.__name__))
    finally:
        if lock_fd is not None:
            os.close(lock_fd)


class _StageOnDownload:
    """Flip the stage from "downloading" to `stage` once the weights land.

    The download happens deep inside the backend call, with no seam to hook, so
    the alternative is reporting "Downloading model (first run)" for the entire
    first run -- including the minutes of real transcribing that follow it.
    huggingface_hub only materialises the snapshot directory once a download has
    completed, so watching for it is an accurate signal.
    """

    def __init__(self, q, repo_id: str, stage: str):
        self.q, self.repo_id, self.stage = q, repo_id, stage
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def __enter__(self) -> "_StageOnDownload":
        self._thread = threading.Thread(target=self._watch, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc_info) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=1.0)

    def _watch(self) -> None:
        from ..core import models

        while not self._stop.wait(CACHE_POLL):
            try:
                if models.is_cached(self.repo_id):
                    self.q.put(("stage", self.stage))
                    return
            except Exception:  # a stage hint is never worth failing the job over
                return


def _do_work(spec: dict, q) -> dict:
    from ..core import audio, catalog, diarization, formats, merge, models, pipeline, relabel

    source = Path(spec["source"])
    out_dir = Path(spec["out_dir"])
    mode = spec["mode"]
    if not source.is_file():
        raise FileNotFoundError(f"The uploaded file is gone: {source.name}")
    if mode != "diarize" and not catalog.supports_speech_language(spec["language"]):
        raise ValueError("The speech model does not support the language of this recording.")

    asr_opts = None if mode == "diarize" else pipeline.TranscribeOptions(
        backend="parakeet",
        model=catalog.PARAKEET_ID,
        language=spec["language"],
        initial_prompt=spec.get("initial_prompt") or None,
    )
    dia_model = (spec.get("diarization_model") or diarization.DEFAULT_MODEL
                 if mode in ("diarize", "both") else None)
    models_used = {"asr_backend": asr_opts.backend if asr_opts else None,
                   "asr_model": asr_opts.model if asr_opts else None, "diarization_model": dia_model}
    q.put(("models", models_used))

    # A live session already produced a draft with a different streaming model.
    # Keep an independent copy beside this final result without consuming it.
    live_transcript_out = None
    live_transcript_src = spec.get("live_transcript")
    if live_transcript_src and Path(live_transcript_src).is_file():
        live_transcript_out = copy_live_transcript(Path(live_transcript_src), out_dir, source.stem)

    # Say what is happening before a multi-GB download stalls the progress bar.
    # Tracked per stage: in `both` mode only one of the two models may be
    # missing, and reporting "downloading" across the other stage as well would
    # show an indeterminate bar for work that is genuinely making progress.
    asr_pending = asr_opts is not None and not models.is_cached(asr_opts.model)
    pack_path = spec.get("speaker_pack_dir")
    pack_dir = Path(pack_path) if pack_path else None
    dia_pending = mode in ("diarize", "both") and pack_dir is None and not models.is_cached(dia_model)

    q.put(("stage", "preparing"))
    samples = None
    needs_pcm = mode in ("diarize", "both")
    if needs_pcm:
        samples = audio.decode(source)
        duration = len(samples) / audio.SAMPLE_RATE
    else:
        duration = audio.probe_duration(source) or 0.0
    q.put(("duration", duration))

    transcript = None
    transcript_json = None
    detected_language = None
    elapsed: dict[str, float] = {}
    if asr_opts is not None:
        if mode == "both":
            diarization.warm_imports()
        q.put(("stage", "downloading" if asr_pending else "transcribing"))
        with _StageOnDownload(q, asr_opts.model, "transcribing") if asr_pending \
                else contextlib.nullcontext():
            result = pipeline.run_transcription(source, out_dir, asr_opts, samples=samples)
        transcript = result.payload
        transcript_json = result.json_path
        detected_language = result.payload.get("language")
        duration = result.duration or duration
        elapsed["transcribe"] = round(result.elapsed, 1)

        if live_transcript_out is not None:
            live_segments = read_live_segments(live_transcript_out)
            transcript["segments"] = merge.link_live_segments(
                transcript.get("segments", []), live_segments,
            )
            transcript["provenance"] = {"live_transcript": live_transcript_out.name}
            if transcript_json is not None:
                formats.write_json(transcript_json, transcript)

    speakers: list[str] = []
    dia_device = None
    speaker_labels_failed = False
    no_speech = bool(transcript and transcript.get("no_speech"))
    if mode in ("diarize", "both") and not no_speech:
        q.put(("stage", "downloading" if dia_pending else "diarizing"))
        can_keep_plain = (
            transcript_json is not None and transcript_json.is_file()
            and (pack_dir is not None or spec.get("origin", "upload") == "upload")
        )
        if can_keep_plain:
            checkpoint = out_dir / SPEECH_CHECKPOINT
            checkpoint.parent.mkdir()
            formats.write_json(checkpoint, {
                "speakers": [], "detected_language": detected_language, "duration": duration,
                "outputs": collect_outputs(out_dir), "speaker_labels_failed": True,
            })
        # A partial speaker result must not take precedence over the complete
        # plain transcript in the reader or exports.
        staging = (tempfile.TemporaryDirectory(prefix=".speakers-", dir=out_dir)
                   if can_keep_plain else contextlib.nullcontext(out_dir))
        with staging as directory:
            speaker_dir = Path(directory)
            try:
                if pack_dir is None:
                    token = diarization.resolve_token(None, env_files=diarization.default_env_files())
                else:
                    from ..core.speaker_pack import installed

                    if not installed(pack_dir):
                        raise RuntimeError(catalog.SPEAKER_LABELS_NEEDED)
                    token = ""
                with _StageOnDownload(q, diarization.DEFAULT_MODEL, "diarizing") if dia_pending \
                        else contextlib.nullcontext():
                    result = pipeline.run_diarization(
                        source, speaker_dir,
                        pipeline.DiarizeOptions(
                            token=token,
                            model=dia_model or diarization.DEFAULT_MODEL,
                            num_speakers=spec.get("num_speakers"),
                            min_speakers=spec.get("min_speakers"),
                            max_speakers=spec.get("max_speakers"),
                            speaker_names=spec.get("speaker_names") or [],
                            earlier=(relabel.spoken_rows(Path(spec["earlier_out_dir"]), source.stem)
                                     if spec.get("earlier_out_dir") else []),
                            timestamps=spec.get("timestamps", False),
                            local_directory=pack_dir,
                        ),
                        transcript, samples=samples,
                    )
            except Exception:
                if not can_keep_plain:
                    raise
                speaker_labels_failed = True
                log.warning("Speaker labels failed; keeping the plain transcript.")
            else:
                if can_keep_plain:
                    for path in result.written:
                        path.replace(out_dir / path.name)
                speakers = relabel.current_speakers(out_dir, source.stem)
                duration = result.duration
                dia_device = result.device
                elapsed["diarize"] = round(result.elapsed, 1)

    completed_models = {**models_used, "diarization_model": None} if speaker_labels_failed or no_speech else models_used
    _write_meta(spec, out_dir, source, mode, duration, detected_language,
                completed_models, dia_device, elapsed)

    return {
        "speakers": speakers,
        "detected_language": detected_language,
        "duration": duration,
        "outputs": collect_outputs(out_dir),
        "speaker_labels_failed": speaker_labels_failed,
        "no_speech": no_speech,
        **models_used,
    }


def copy_live_transcript(source: Path, out_dir: Path, stem: str) -> Path:
    """Copy draft provenance into this run without consuming the retry source."""
    from ..core import formats

    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{stem}.live.json"
    shutil.copy2(source, target)
    formats.hide(target)
    return target


def read_live_segments(path: Path) -> list[dict]:
    """Return usable draft segments; a malformed draft must not fail final ASR."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return []
    segments = data.get("segments") if isinstance(data, dict) else None
    return [segment for segment in segments if isinstance(segment, dict)] if isinstance(segments, list) else []


def _write_meta(spec: dict, out_dir: Path, source: Path, mode: str,
                duration: Optional[float], detected_language: Optional[str],
                models_used: dict, dia_device: Optional[str], elapsed: dict) -> None:
    """Write `<stem>.meta.json`, the provenance record every run leaves behind."""
    from .. import __version__
    from ..core import formats

    origin = spec.get("origin", "upload")
    payload = {
        "schema": "meta/v1",
        "parello_version": __version__,
        "job_id": spec.get("job_id"),
        "retry_of": spec.get("retry_of"),
        "origin": origin,
        "filename": spec.get("filename"),
        "mode": mode,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "recorded_at": spec.get("recorded_at"),
        "duration": round(duration, 3) if duration else None,
        "language_requested": spec.get("language", "auto"),
        "language_detected": detected_language,
        "asr": ({"backend": models_used["asr_backend"], "model": models_used["asr_model"]}
                if models_used["asr_backend"] else None),
        "live": ({"backend": spec.get("live_backend"), "model": spec.get("live_model"),
                  "context_size": spec.get("live_context_size"),
                  "chunk_seconds": spec.get("live_chunk_seconds")}
                 if origin == "live" else None),
        "diarization": ({"model": models_used["diarization_model"], "device": dia_device,
                         "num_speakers": spec.get("num_speakers")}
                        if models_used["diarization_model"] else None),
        "capture": spec.get("capture") if origin == "live" else None,
        "elapsed": elapsed,
    }
    formats.write_json(out_dir / f"{source.stem}.meta.json", payload)


def collect_outputs(out_dir: Path) -> list[dict]:
    """Label and order the files a run produced. Most specific suffix wins, so
    `.diarized.txt` must be tested before `.txt`."""
    if not out_dir.is_dir():
        return []
    kinds = [
        (".brief.md", "Meeting brief", 0),
        (".diarized.txt", "Speaker transcript", 1),
        (".diarized.srt", "Subtitles with speakers", 2),
        (".diarized.json", "Speaker transcript (JSON)", 3),
        (".brief.json", "Meeting brief (JSON)", 4),
        (".speakers.json", "Speaker turns (JSON)", 5),
        (".txt", "Transcript", 6),
        (".srt", "Subtitles", 7),
        (".vtt", "WebVTT", 8),
        (".live.json", "Live transcript (JSON)", 9),
        (".meta.json", "Run metadata", 10),
        (".polished.json", "Polished transcript (JSON)", 10),
        (".json", "Transcript (JSON)", 11),
        (".rttm", "RTTM", 12),
    ]
    files = []
    for path in sorted(out_dir.iterdir()):
        if not path.is_file() or path.suffix == ".tmp" \
                or path.name.endswith(".original.json"):   # saved speaker labels, not a download
            continue
        label, rank = "File", 99
        for suffix, name, order in kinds:
            if path.name.endswith(suffix):
                label, rank = name, order
                break
        files.append({"name": path.name, "label": label, "rank": rank,
                      "size": path.stat().st_size})
    files.sort(key=lambda f: (f["rank"], f["name"]))
    return files
