#!/usr/bin/env python3
"""Benchmark only already-cached local dictation models on synthetic speech."""

from __future__ import annotations

import argparse
import ipaddress
import json
import math
import os
import platform
import re
import resource
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from importlib import metadata
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
CLEANUP_TIMEOUT_SECONDS = 180
CLEANUP_OUTPUT_TOKEN_LIMITS = {10: 128, 30: 256, 120: 768}
OLLAMA_METADATA_TIMEOUT_SECONDS = 10
LONG_SPEECH_RATE = 220
OLLAMA_LOCAL_BASE_URL = "http://127.0.0.1:11434"

# Model and tokenizer resolution must remain offline for the entire run.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"


def peak_rss_bytes() -> int:
    """Return this process's high-water RSS in bytes (macOS reports bytes)."""
    high_water = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(high_water if platform.system() == "Darwin" else high_water * 1024)


def run_case(
    case: dict[str, Any],
    runner: Callable[[dict[str, Any]], Any],
    clock: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Run one injected model case and retain failures as unavailable data."""
    started = clock()
    try:
        result = runner(case)
        status = "ok"
        error = None
    except Exception as exc:  # A missing/unsupported model is a benchmark result.
        result = None
        status = "unavailable"
        error = f"{type(exc).__name__}: {exc}"
    elapsed = max(0.0, clock() - started)
    row: dict[str, Any] = {
        "id": case["id"],
        "status": status,
        "elapsed_s": round(elapsed, 4),
        "peak_rss_bytes": peak_rss_bytes(),
    }
    if status == "ok":
        row["result"] = result
    else:
        row["error"] = error
    return row


def percentile(values: list[float], quantile: float) -> float | None:
    """Nearest-rank percentile, stable for small benchmark samples."""
    if not values:
        return None
    if not 0 < quantile <= 1:
        raise ValueError("quantile must be in (0, 1]")
    ordered = sorted(float(value) for value in values)
    return ordered[max(0, math.ceil(quantile * len(ordered)) - 1)]


def load_corpus(path: Path) -> list[dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    cases = raw.get("corpus") if isinstance(raw, dict) and raw.get("version") == 1 else None
    if not isinstance(cases, list):
        raise ValueError("corpus must be a v1 object with a corpus list")

    seen: set[str] = set()
    required = {"id", "language", "duration_s", "expected_text", "critical_terms"}
    for case in cases:
        if not isinstance(case, dict) or not required <= set(case):
            raise ValueError("each corpus case is missing required fields")
        case_id = case["id"]
        if not isinstance(case_id, str) or not case_id.strip():
            raise ValueError("corpus case id must be a nonempty string")
        if case_id in seen:
            raise ValueError(f"duplicate corpus id: {case_id}")
        seen.add(case_id)
        if not isinstance(case["language"], str):
            raise ValueError(f"{case_id}: language must be a string")
        if not isinstance(case["duration_s"], (int, float)) or case["duration_s"] <= 0:
            raise ValueError(f"{case_id}: duration_s must be positive")
        if not isinstance(case["expected_text"], str):
            raise ValueError(f"{case_id}: expected_text must be a string")
        if not isinstance(case["critical_terms"], list) or not all(
            isinstance(term, str) for term in case["critical_terms"]
        ):
            raise ValueError(f"{case_id}: critical_terms must be a list of strings")
        if case.get("kind") != "silence" and not (
            isinstance(case.get("speech_text"), str) or isinstance(case.get("parts"), list)
        ):
            raise ValueError(f"{case_id}: expected speech_text, parts, or kind=silence")
    return cases


def _say(text: str, voice: str, destination: Path, *, rate: int | None = None) -> None:
    command = ["say", "-v", voice]
    if rate is not None:
        command.extend(["-r", str(rate)])
    command.extend(["-o", str(destination), text])
    subprocess.run(
        command,
        check=True,
        capture_output=True,
        text=True,
    )


def _audio_duration(path: Path) -> float:
    result = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    return float(result.stdout.strip())


def _ffmpeg(inputs: list[Path], output: Path, duration_s: float, *, silence: bool = False) -> None:
    command = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if silence:
        command.extend(["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono"])
    else:
        command.extend([item for path in inputs for item in ("-i", str(path))])
        if len(inputs) > 1:
            pads = "".join(f"[{index}:a]" for index in range(len(inputs)))
            command.extend([
                "-filter_complex",
                f"{pads}concat=n={len(inputs)}:v=0:a=1,apad[out]",
                "-map",
                "[out]",
            ])
        else:
            command.extend(["-af", "apad"])
    command.extend([
        "-t", str(duration_s), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(output)
    ])
    subprocess.run(command, check=True, capture_output=True, text=True)


def synthesize_case(case: dict[str, Any], destination: Path, temp_dir: Path) -> None:
    """Use built-in macOS voices and ffmpeg; no network or personal audio."""
    duration = float(case["duration_s"])
    if case.get("kind") == "silence":
        _ffmpeg([], destination, duration, silence=True)
        return

    parts = case.get("parts")
    if not parts:
        text = case["speech_text"]
        # A long case is expanded from a harmless synthetic sentence so the
        # generated signal reaches the requested bounded duration.
        if duration >= 60:
            repetitions = max(1, math.ceil(duration * 2.4 / max(1, len(text.split()))))
            text = " ".join([text] * repetitions)
        parts = [{"voice": case["voice"], "text": text}]

    generated: list[Path] = []
    for index, part in enumerate(parts):
        source = temp_dir / f"{case['id']}-{index}.aiff"
        rate = LONG_SPEECH_RATE if duration >= 60 else None
        _say(part["text"], part["voice"], source, rate=rate)
        generated.append(source)
    spoken_duration = sum(_audio_duration(path) for path in generated)
    if spoken_duration > duration:
        raise RuntimeError(
            f"complete synthetic speech is {spoken_duration:.2f}s and exceeds target duration {duration:.2f}s"
        )
    _ffmpeg(generated, destination, duration)


def _package_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def _runtime_version(program: str, args: list[str]) -> str | None:
    try:
        result = subprocess.run([program, *args], check=True, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    return (result.stdout or result.stderr).strip().splitlines()[0]


def environment_metadata() -> dict[str, Any]:
    cpu = None
    memory = None
    if platform.system() == "Darwin":
        for key, variable in (("cpu", "machdep.cpu.brand_string"), ("memory_total_bytes", "hw.memsize")):
            try:
                value = subprocess.run(["sysctl", "-n", variable], check=True, capture_output=True, text=True).stdout.strip()
                if key == "cpu":
                    cpu = value
                else:
                    memory = int(value)
            except (OSError, ValueError, subprocess.CalledProcessError):
                pass
    return {
        "os": platform.platform(),
        "machine": platform.machine(),
        "cpu": cpu,
        "memory_total_bytes": memory,
        "python": platform.python_version(),
        "packages": {
            name: _package_version(name)
            for name in ("mlx", "parakeet-mlx", "torch")
        },
        "runtimes": {"ollama": _runtime_version("ollama", ["--version"])},
    }


def model_residency_snapshot(parakeet_model_cache: dict[str, Any] | None = None) -> dict[str, Any]:
    """Sample benchmark and local-model residency at a named pipeline stage."""
    python_rss = 0
    ollama_rss = 0
    try:
        processes = subprocess.run(
            ["ps", "-A", "-o", "pid=,rss=,comm="],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        for line in processes.splitlines():
            parts = line.strip().split(None, 2)
            if len(parts) != 3:
                continue
            try:
                pid, rss_kib = int(parts[0]), int(parts[1])
            except ValueError:
                continue
            command = parts[2].casefold()
            if pid == os.getpid():
                python_rss = rss_kib * 1024
            elif "ollama" in command or "llama_server" in command:
                ollama_rss += rss_kib * 1024
    except (OSError, subprocess.CalledProcessError):
        python_rss = peak_rss_bytes()

    loaded_models: list[dict[str, str]] = []
    try:
        result = subprocess.run(["ollama", "ps"], check=True, capture_output=True, text=True, timeout=10)
        loaded_models = parse_ollama_ps(result.stdout)
    except (OSError, subprocess.SubprocessError):
        pass
    return {
        "python_process_current_rss_bytes": python_rss,
        "ollama_processes_current_rss_bytes": ollama_rss,
        "combined_current_rss_bytes": python_rss + ollama_rss,
        "ollama_loaded_models": loaded_models,
        "parakeet_model_cache": {
            "cached_models": sorted(parakeet_model_cache or {}),
            "cached": bool(parakeet_model_cache),
        },
    }


def _load_parakeet_model(model: str) -> Any:
    from parakeet_mlx import from_pretrained

    return from_pretrained(model)


def run_parakeet_cached(
    source: Path,
    options: Any,
    language: str | None,
    model_cache: dict[str, Any],
) -> tuple[list[dict[str, Any]], str | None]:
    """Transcribe through one resident Parakeet model across benchmark samples."""
    from parello.core import asr

    model = model_cache.get(options.model)
    if model is None:
        model = _load_parakeet_model(options.model)
        model_cache[options.model] = model
    kwargs = {
        "chunk_duration": getattr(options, "chunk_duration", 120.0),
        "overlap_duration": getattr(options, "overlap_duration", 15.0),
    }
    result = model.transcribe(str(source), **asr.accepted_kwargs(model.transcribe, kwargs))
    segments = [
        {"text": sentence.text}
        for sentence in (getattr(result, "sentences", []) or [])
        if getattr(sentence, "text", "").strip()
    ]
    return segments, language


def _case_result(
    case: dict[str, Any],
    audio_path: Path,
    *,
    backend: str,
    model: str,
    language: str | None,
    parakeet_model_cache: dict[str, Any] | None = None,
) -> dict[str, Any]:
    from parello.core import asr
    from parello.core.pipeline import TranscribeOptions

    options = TranscribeOptions(backend=backend, model=model, language=language or "auto").resolve()

    def runner(_case: dict[str, Any]) -> dict[str, Any]:
        if parakeet_model_cache is None:
            segments, detected = asr.run_parakeet(audio_path, options, language)
        else:
            segments, detected = run_parakeet_cached(
                audio_path, options, language, parakeet_model_cache
            )
        text = " ".join(segment["text"].strip() for segment in segments if segment.get("text", "").strip())
        return {
            "text": text,
            "detected_language": detected,
            "critical_terms_present": [term for term in case["critical_terms"] if critical_term_present(text, term)],
            "critical_terms_missing": [term for term in case["critical_terms"] if not critical_term_present(text, term)],
            "expected_text": case["expected_text"],
        }

    return run_case(case, runner)


def _summarize(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str, str, str, int | None], list[dict[str, Any]]] = {}
    for row in rows:
        if row.get("status") != "ok":
            continue
        key = (
            row["backend"],
            row["model"],
            row["measurement"],
            row["language"],
            row.get("target_audio_duration_s"),
        )
        groups.setdefault(key, []).append(row)
    result = []
    for (backend, model, measurement, language, duration_s), samples in sorted(groups.items()):
        latencies = [sample["elapsed_s"] for sample in samples]
        summary = {
            "backend": backend,
            "model": model,
            "measurement": measurement,
            "language": language,
            "count": len(samples),
            "p50_s": round(statistics.median(latencies), 4),
            "p95_s": round(percentile(latencies, 0.95) or 0.0, 4),
            "peak_rss_bytes": max(sample["peak_rss_bytes"] for sample in samples),
        }
        if duration_s is not None:
            summary["target_audio_duration_s"] = duration_s
        result.append(summary)
    return result


def _is_cloud_model_name(model: str) -> bool:
    tag = model.rsplit(":", 1)[-1].casefold()
    return tag == "cloud" or tag.endswith("-cloud")


def _is_loopback_endpoint(base_url: str) -> bool:
    try:
        parsed = urllib.parse.urlsplit(base_url)
        if parsed.scheme != "http" or parsed.username or parsed.password or parsed.query or parsed.fragment:
            return False
        host = parsed.hostname
        if host == "localhost":
            return True
        return bool(host and ipaddress.ip_address(host).is_loopback)
    except ValueError:
        return False


def local_ollama_model_info(model: str, base_url: str) -> tuple[dict[str, Any] | None, str]:
    """Verify positive local weights on the exact loopback daemon used for chat."""
    if not _is_loopback_endpoint(base_url):
        return None, "Ollama endpoint is not a verified loopback address"
    if _is_cloud_model_name(model):
        return None, "Ollama cloud models are not allowed in the offline benchmark"
    try:
        request = urllib.request.Request(f"{base_url.rstrip('/')}/api/tags")
        with urllib.request.urlopen(request, timeout=OLLAMA_METADATA_TIMEOUT_SECONDS) as response:
            body = json.load(response)
    except (OSError, ValueError) as exc:
        return None, f"could not verify a local Ollama model: {type(exc).__name__}: {exc}"
    records = body.get("models") if isinstance(body, dict) else None
    if not isinstance(records, list):
        return None, "Ollama /api/tags did not return a model list"
    record = next((
        item for item in records
        if isinstance(item, dict) and model in {item.get("name"), item.get("model")}
    ), None)
    if record is None:
        return None, f"model {model} is not listed by the Ollama endpoint used for chat"
    if record.get("remote_host") or record.get("remote_model"):
        return None, f"model {model} is marked as remote by the Ollama endpoint"
    size = record.get("size")
    digest = record.get("digest")
    if isinstance(size, bool) or not isinstance(size, int) or size <= 0 or not isinstance(digest, str) or not digest.strip():
        return None, f"model {model} has no verifiable local weights in the Ollama endpoint"
    return {"name": model, "size_bytes": size, "digest": digest}, "verified local model weights"


def parse_ollama_ps(output: str) -> list[dict[str, str]]:
    """Parse the fixed-column `ollama ps` display without splitting size units."""
    loaded: list[dict[str, str]] = []
    for line in output.splitlines()[1:]:
        columns = line.split()
        if len(columns) < 7:
            continue
        size_end = 4 if columns[3] in {"B", "KB", "MB", "GB", "TB"} else 3
        processor_start = size_end
        context_index = processor_start + 2 if columns[processor_start].endswith("%") else processor_start + 1
        if context_index >= len(columns):
            continue
        loaded.append({
            "name": columns[0],
            "id": columns[1],
            "size": " ".join(columns[2:size_end]),
            "processor": " ".join(columns[processor_start:context_index]),
            "context": columns[context_index],
            "until": " ".join(columns[context_index + 1:]),
        })
    return loaded


def cleanup_transcript(source: str, target_words: int) -> str:
    """Scale a synthetic cleanup transcript with distinct, complete sentences."""
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", source.strip()) if part.strip()]
    chosen: list[str] = []
    words = 0
    for sentence in sentences:
        if words >= target_words:
            break
        chosen.append(sentence)
        words += len(sentence.split())
    return " ".join(chosen)


def cleanup_critical_terms(transcript: str) -> list[str]:
    """Choose negation and service terms that actually occur in this input."""
    return [term for term in ("not", "network service") if critical_term_present(transcript, term)]


def critical_term_present(text: str, term: str) -> bool:
    """Match whole words/phrases so terms like `not` do not match `notes`."""
    words = [re.escape(word) for word in term.casefold().split()]
    if not words:
        return False
    phrase = r"\s+".join(words)
    return re.search(rf"(?<!\w){phrase}(?!\w)", text.casefold()) is not None


def bounded_ollama_complete(
    system: str,
    user: str,
    *,
    model: str,
    base_url: str,
    max_output_tokens: int,
    timeout_seconds: int,
) -> dict[str, Any]:
    """Call local Ollama with explicit context, output, and wall-time bounds."""
    from parello.llm import ollama

    if max_output_tokens < 1 or timeout_seconds < 1:
        raise ValueError("output-token and timeout limits must be positive")
    estimate = int((len(system) + len(user)) / ollama.CHARS_PER_TOKEN) + max_output_tokens
    num_ctx = max(ollama.MIN_CTX, estimate)
    ceiling = ollama.model_context_length(base_url, model)
    if ceiling and num_ctx > ceiling:
        raise RuntimeError(f"request context {num_ctx} exceeds {model} limit {ceiling}")

    payload = {
        "model": model,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "stream": False,
        "think": False,
        "options": {"num_ctx": num_ctx, "num_predict": max_output_tokens, "temperature": 0.2},
    }
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/api/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
        body = json.load(response)
    message = body.get("message") or {}
    content = message.get("content", "").strip()
    if not content:
        raise RuntimeError(f"Ollama returned an empty response (done_reason={body.get('done_reason')!r})")
    return {
        "text": content,
        "prompt_tokens": body.get("prompt_eval_count"),
        "completion_tokens": body.get("eval_count"),
        "done_reason": body.get("done_reason"),
    }


def _cleanup_cases(
    rows: list[dict[str, Any]],
    corpus: list[dict[str, Any]],
    model: str,
    base_url: str,
    *,
    repeats: int = 10,
) -> dict[str, Any]:
    model_info, verification = local_ollama_model_info(model, base_url)
    if model_info is None:
        rows.append({"id": "cleanup", "backend": "ollama", "model": model, "status": "skipped", "reason": verification})
        return {"verified": False, "reason": verification}

    source = next(case for case in corpus if case["id"] == "en-long-120s")["speech_text"]
    system = "Correct punctuation and grammar only. Preserve names, numbers, negation, meaning, and language. Return only the corrected text."
    if repeats < 1:
        raise ValueError("cleanup repeats must be at least 1")
    for duration in (10, 30, 120):
        max_output_tokens = CLEANUP_OUTPUT_TOKEN_LIMITS[duration]
        transcript = cleanup_transcript(source, target_words=math.ceil(duration * 2.4))
        repeat_numbers = range(0, repeats + 1) if duration == 10 else range(1, repeats + 1)
        for repeat in repeat_numbers:
            first_load = duration == 10 and repeat == 0
            repeat_label = "first-load" if first_load else f"{repeat:02d}"
            case = {
                "id": f"cleanup-{duration}s-{repeat_label}",
                "language": "en",
                "duration_s": duration,
                "expected_text": transcript,
                "critical_terms": cleanup_critical_terms(transcript),
            }

            def runner(_case: dict[str, Any], user_text: str = transcript) -> dict[str, Any]:
                response = bounded_ollama_complete(
                    system,
                    user_text,
                    model=model,
                    base_url=base_url,
                    max_output_tokens=max_output_tokens,
                    timeout_seconds=CLEANUP_TIMEOUT_SECONDS,
                )
                cleaned = response["text"]
                return {
                    "text": cleaned,
                    "prompt_tokens": response["prompt_tokens"],
                    "completion_tokens": response["completion_tokens"],
                    "done_reason": response["done_reason"],
                    "max_output_tokens": max_output_tokens,
                    "output_words": len(cleaned.split()),
                    "word_retention_ratio": round(len(cleaned.split()) / max(1, len(user_text.split())), 3),
                    "critical_terms_present": [term for term in case["critical_terms"] if critical_term_present(cleaned, term)],
                    "critical_terms_missing": [term for term in case["critical_terms"] if not critical_term_present(cleaned, term)],
                }

            row = run_case(case, runner)
            row.update({
                "backend": "ollama",
                "model": model,
                "measurement": "cleanup_first_load" if first_load else "cleanup",
                "language": "en",
                "input_words": len(transcript.split()),
                "target_audio_duration_s": duration,
                "cleanup_repeat": repeat,
                "cleanup_repeats": repeats,
                "timeout_seconds": CLEANUP_TIMEOUT_SECONDS,
                "max_output_tokens": max_output_tokens,
                "local_model": model_info,
            })
            rows.append(row)
    return {"verified": True, **model_info}


def run_benchmark(
    corpus: list[dict[str, Any]],
    output_path: Path,
    repeats: int,
    ollama_model: str,
    cleanup_repeats: int = 10,
) -> dict[str, Any]:
    from parello.core import asr, models

    rows: list[dict[str, Any]] = []
    report: dict[str, Any] = {
        "schema": "dictation-benchmark/v1",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "environment": environment_metadata(),
        "configuration": {
            "offline_only": True,
            "warm_repeats_per_supported_language": repeats,
            "cleanup_repeats_per_duration": cleanup_repeats,
            "default_backend": "parakeet",
            "local_cleanup_model": ollama_model,
            "cleanup_timeout_seconds": CLEANUP_TIMEOUT_SECONDS,
            "cleanup_max_output_tokens": {f"{duration}s": limit for duration, limit in CLEANUP_OUTPUT_TOKEN_LIMITS.items()},
            "peak_rss_note": "Process high-water RSS; it is not a per-case allocation delta.",
        },
        "results": rows,
    }

    with tempfile.TemporaryDirectory(prefix="parello-dictation-bench-") as temp:
        temp_dir = Path(temp)
        audio_files: dict[str, Path] = {}
        for case in corpus:
            path = temp_dir / f"{case['id']}.wav"
            try:
                synthesize_case(case, path, temp_dir)
                audio_files[case["id"]] = path
            except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                rows.append({"id": case["id"], "status": "unavailable", "reason": f"synthetic audio generation failed: {exc}"})

        short_by_language = {
            language: next(case for case in corpus if case["id"] == f"{language}-short")
            for language in ("en", "de", "ar")
            if any(case["id"] == f"{language}-short" for case in corpus)
        }
        models_to_test = [
            {"backend": "parakeet", "model": asr.DEFAULT_MODELS["parakeet"], "languages": ("en", "de")},
        ]
        parakeet_model_cache: dict[str, Any] = {}
        before_models_residency = model_residency_snapshot(parakeet_model_cache)
        for spec in models_to_test:
            backend, model = spec["backend"], spec["model"]
            module_name = "parakeet_mlx"
            if not asr.module_available(module_name):
                rows.append({"id": backend, "backend": backend, "model": model, "status": "skipped", "reason": f"{module_name} is not installed"})
                continue
            if not models.is_cached(model):
                rows.append({"id": backend, "backend": backend, "model": model, "status": "skipped", "reason": "model weights are not cached; benchmark never downloads weights"})
                continue

            is_first = True
            for language in spec["languages"]:
                case = short_by_language[language]
                path = audio_files.get(case["id"])
                if not path:
                    continue
                if is_first:
                    row = _case_result(
                        case,
                        path,
                        backend=backend,
                        model=model,
                        language=language,
                        parakeet_model_cache=parakeet_model_cache if backend == "parakeet" else None,
                    )
                    row.update({"backend": backend, "model": model, "measurement": "first_load", "language": language})
                    rows.append(row)
                    is_first = False
                for repeat in range(1, repeats + 1):
                    sample = {**case, "id": f"{backend}-{language}-warm-{repeat:02d}"}
                    row = _case_result(
                        sample,
                        path,
                        backend=backend,
                        model=model,
                        language=language,
                        parakeet_model_cache=parakeet_model_cache if backend == "parakeet" else None,
                    )
                    row.update({"backend": backend, "model": model, "measurement": "warm", "language": language})
                    rows.append(row)

            special_cases = (
                    ("silence", "silence", "auto"),
                    ("mixed-en-de", "mixed_language", "auto"),
                    ("en-technical-number", "technical", "en"),
            )
            for case_id, measurement, language in special_cases:
                path = audio_files.get(case_id)
                if path:
                    case = next(item for item in corpus if item["id"] == case_id)
                    row = _case_result(
                        case, path, backend=backend, model=model, language=None if language == "auto" else language,
                        parakeet_model_cache=parakeet_model_cache if backend == "parakeet" else None,
                    )
                    row.update({"backend": backend, "model": model, "measurement": measurement, "language": language})
                    rows.append(row)

            long_case = next(item for item in corpus if item["id"] == "en-long-120s")
            long_path = audio_files.get(long_case["id"])
            if long_path:
                row = _case_result(
                    long_case,
                    long_path,
                    backend=backend,
                    model=model,
                    language="en",
                    parakeet_model_cache=parakeet_model_cache if backend == "parakeet" else None,
                )
                row.update({"backend": backend, "model": model, "measurement": "bounded_120s", "language": "en"})
                rows.append(row)

        stt_residency = model_residency_snapshot(parakeet_model_cache)
        report["configuration"]["cleanup_model_verification"] = _cleanup_cases(
            rows, corpus, ollama_model, OLLAMA_LOCAL_BASE_URL, repeats=cleanup_repeats
        )
        combined_residency = model_residency_snapshot(parakeet_model_cache)

    report["latency_summary"] = _summarize(rows)
    report["model_residency"] = {
        "before_model_inference": before_models_residency,
        "after_stt_models": stt_residency,
        "after_stt_and_cleanup_models": combined_residency,
        "python_process_peak_rss_bytes": peak_rss_bytes(),
        "note": "RSS includes the benchmark and Ollama workers, but may not include all Metal unified-memory allocations; ollama ps records reported model placement.",
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path, default=ROOT / "tests/fixtures/dictation/corpus.json")
    parser.add_argument("--output", type=Path, default=ROOT / "docs/benchmarks/dictation-results.json")
    parser.add_argument("--repeats", type=int, default=10, help="Warm runs per language and supported backend.")
    parser.add_argument("--cleanup-repeats", type=int, default=10, help="Cleanup runs at each input duration.")
    parser.add_argument("--ollama-model", default="qwen3.5:4b")
    args = parser.parse_args(argv)
    if args.repeats < 1:
        parser.error("--repeats must be at least 1")
    if args.cleanup_repeats < 1:
        parser.error("--cleanup-repeats must be at least 1")
    corpus = load_corpus(args.corpus)
    report = run_benchmark(corpus, args.output, args.repeats, args.ollama_model, args.cleanup_repeats)
    print(json.dumps({"output": str(args.output), "summary": report["latency_summary"]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
