"""Reading secrets from `.env`, shared by every module that needs one.

The environment always wins, followed by the working directory's `.env`, the
source checkout's `.env` (when running from an editable install), and finally
`~/.parello/.env` for a value that should survive across projects. Nothing here
is parello-specific -- it is just where a local tool without its own secret
store looks.
"""

from __future__ import annotations

import os
import json
from importlib.metadata import distribution, PackageNotFoundError
from urllib.parse import urlsplit, unquote
from pathlib import Path
from typing import Optional


def default_env_files() -> tuple[Path, ...]:
    """Where we look for a token, in order. The environment always wins."""
    files = [Path.cwd() / ".env"]
    source_root = _source_checkout_root()
    if source_root is not None:
        files.append(source_root / ".env")
    files.append(Path.home() / ".parello" / ".env")
    return tuple(dict.fromkeys(files))


def _source_checkout_root() -> Optional[Path]:
    """Find the checkout root for editable installs, independent of launch cwd."""
    for candidate in Path(__file__).resolve().parents:
        if ((candidate / "pyproject.toml").is_file()
                and (candidate / "backend" / "parello" / "__init__.py").is_file()):
            return candidate
    # Bundled code still honors configuration belonging to the installed editable package.
    # Only the .env location is reused; executable source always comes from the bundle.
    try:
        origin = json.loads(distribution("parello").read_text("direct_url.json") or "{}")
        url = urlsplit(origin.get("url", ""))
        if origin.get("dir_info", {}).get("editable") and url.scheme == "file" and not url.netloc:
            root = Path(unquote(url.path))
            if (root / "pyproject.toml").is_file():
                return root
    except (PackageNotFoundError, OSError, ValueError, TypeError, AttributeError):
        pass
    return None


def read_env_var(names: tuple[str, ...], env_files: tuple[Path, ...] = ()) -> Optional[str]:
    """Read aliases from the environment first, then files in priority order."""
    for name in names:
        value = os.getenv(name, "").strip()
        if value:
            return value

    for path in env_files:
        if not path.is_file():
            continue
        values: dict[str, str] = {}
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if key in names:
                values.setdefault(key, value.strip().strip("'\""))

        for name in names:
            value = values.get(name, "")
            if value:
                os.environ.setdefault(name, value)
                return os.getenv(name, "").strip() or value
    return None
