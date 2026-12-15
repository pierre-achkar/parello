"""Prove the transcribe -> diarize pipeline makes no outbound network connections.

Generates a short EN/DE two-speaker recording with macOS `say`, then runs the real
transcription and diarization pipelines in a child process under `sandbox-exec`
(outbound network to non-loopback denied) with an audit hook that records every
non-loopback socket attempt, even ones the sandbox blocks. Offline env flags are
stripped so the product defaults are what gets tested. Uses temp dirs only.

    python scripts/verify_no_network.py [--keep]
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SANDBOX = (
    '(version 1)(allow default)(deny network-outbound)'
    '(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))'
)
OFFLINE_VARS = ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE")
LINES = [  # (voice, text), alternating speakers
    ("Samantha", "Good morning everyone. Let's start with the status of the release."),
    ("Anna", "Guten Morgen. Ich habe gestern die Tests abgeschlossen und alles sieht gut aus."),
    ("Samantha", "Great. Are there any open issues we should discuss before we ship?"),
    ("Anna", "Ja, es gibt noch ein kleines Problem mit der Anmeldung auf dem Mac."),
    ("Samantha", "Understood. I will look into the login problem this afternoon."),
    ("Anna", "Perfekt. Dann können wir morgen früh die neue Version veröffentlichen."),
]


def external_target(event: str, args: tuple):
    """(host, port) if an audit event targets a non-loopback address, else None."""
    if event == "socket.getaddrinfo":
        addr = (args[0], args[1])
    elif event in ("socket.connect", "socket.sendmsg"):
        addr = args[1]
    elif event == "socket.sendto":
        addr = args[2]
    else:
        return None
    if not isinstance(addr, tuple) or not addr:  # AF_UNIX paths are str/bytes
        return None
    host = addr[0].decode() if isinstance(addr[0], bytes) else addr[0]
    port = addr[1] if len(addr) > 1 else None
    if host is None or host == "localhost" or host.startswith("127.") or host in ("::1", "::ffff:127.0.0.1"):
        return None
    return str(host), port


def child(wav: Path, work: Path, record: Path) -> int:
    import traceback

    def hook(event, args):
        target = external_target(event, args)
        if target:
            stack = [f"{f.filename.split('site-packages/')[-1]}:{f.lineno} {f.name}"
                     for f in traceback.extract_stack()[:-1]
                     if ("site-packages" in f.filename or "parello" in f.filename) and not any(x in f.filename for x in ("urllib3", "requests/"))]
            with record.open("a") as fh:
                fh.write(json.dumps({"event": event, "host": target[0], "port": target[1], "stack": stack[-12:]}) + "\n")

    sys.addaudithook(hook)
    from parello.core import diarization, pipeline
    from parello.core.env import default_env_files

    out = work / "out"
    out.mkdir(parents=True)
    # Shipped defaults: Parakeet, language auto-detected.
    transcript = pipeline.run_transcription(wav, out, pipeline.TranscribeOptions(formats=("json",)))
    token = diarization.resolve_token(None, default_env_files())
    pipeline.run_diarization(wav, out, pipeline.DiarizeOptions(token=token), transcript=transcript.payload)
    return 0


def make_audio(tmp: Path) -> Path:
    parts = []
    for i, (voice, text) in enumerate(LINES):
        aiff, wav = tmp / f"s{i}.aiff", tmp / f"s{i}.wav"
        subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(aiff), "-ar", "16000", "-ac", "1", str(wav)], check=True)
        parts.append(wav)
    lst = tmp / "list.txt"
    lst.write_text("".join(f"file '{p}'\n" for p in parts))
    out = tmp / "meeting.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst),
                    "-ar", "16000", "-ac", "1", str(out)], check=True)
    return out


def sandboxed(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(["sandbox-exec", "-p", SANDBOX, *cmd], **kw)


def self_check() -> None:
    """The sandbox must block an external connect and still allow loopback, or nothing below counts."""
    probe = ("import socket,sys\n"
             "try: socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=5)\n"
             "except OSError: sys.exit(1)\n")
    with socket.socket() as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        local = sandboxed([sys.executable, "-c", probe, "127.0.0.1", str(srv.getsockname()[1])])
    external = sandboxed([sys.executable, "-c", probe, "1.1.1.1", "80"])
    if local.returncode != 0 or external.returncode == 0:
        sys.exit(f"FAIL: sandbox self-check (loopback rc={local.returncode}, external rc={external.returncode}); result would be meaningless")
    print("sandbox self-check ok: external blocked, loopback allowed")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--keep", action="store_true", help="keep the temp dir")
    ap.add_argument("--child", nargs=3, metavar=("WAV", "WORK", "RECORD"), help=argparse.SUPPRESS)
    args = ap.parse_args()
    if args.child:
        return child(*map(Path, args.child))

    self_check()
    tmp = Path(tempfile.mkdtemp(prefix="parello-nonet-"))
    try:
        t0 = time.time()
        wav = make_audio(tmp)
        print(f"audio: {wav} ({time.time() - t0:.1f}s to generate)")
        work, record = tmp / "work", tmp / "attempts.jsonl"
        env = {k: v for k, v in os.environ.items() if k not in OFFLINE_VARS}
        t1 = time.time()
        proc = sandboxed([sys.executable, __file__, "--child", str(wav), str(work), str(record)], env=env)
        elapsed = time.time() - t1

        attempts = [json.loads(line) for line in record.read_text().splitlines()] if record.exists() else []
        problems = []
        if proc.returncode:
            problems.append(f"child exit code {proc.returncode}")
        outputs = ["out/meeting.json", "out/meeting.diarized.json", "out/meeting.speakers.json"]
        for name in outputs:
            p = work / name
            if not p.exists() or p.stat().st_size == 0:
                problems.append(f"missing/empty output: {name}")
        if not problems:
            if not json.loads((work / "out/meeting.speakers.json").read_text()).get("speakers"):
                problems.append("no speakers in diarized transcript")
        if attempts:
            problems.append(f"{len(attempts)} external network attempt(s)")

        groups: dict = {}  # calling stack -> {"events": count, "hosts": set of host:port}
        for a in attempts:
            g = groups.setdefault(tuple(a["stack"]), {"n": 0, "hosts": set()})
            g["n"] += 1
            g["hosts"].add(f"{a['host']}:{a['port']}")
        for stack, g in groups.items():
            hosts = sorted(h for h in g["hosts"] if not h[0].isdigit() and not h.startswith("2600"))  # names; IPs are their resolutions
            print(f"  ATTEMPT x{g['n']} hosts={hosts or sorted(g['hosts'])[:3]}")
            for frame in stack:
                print(f"      {frame}")
        print(f"pipeline elapsed {elapsed:.1f}s")
        print("PASS: no external network attempts" if not problems else "FAIL: " + "; ".join(problems))
        return 1 if problems else 0
    finally:
        if args.keep:
            print(f"kept: {tmp}")
        else:
            subprocess.run(["rm", "-rf", str(tmp)])


if __name__ == "__main__":
    raise SystemExit(main())
