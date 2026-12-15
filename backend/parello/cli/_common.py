"""Shared CLI wiring: the top-level error handling the desktop entry point uses."""

from __future__ import annotations

import logging
import sys
from typing import Callable, Optional


def run(main: Callable[[Optional[list[str]]], int], argv: Optional[list[str]] = None) -> int:
    """Invoke `main`, turning exceptions into a one-line message and exit code."""
    log = logging.getLogger("parello")
    try:
        return main(argv)
    except KeyboardInterrupt:
        print("\nInterrupted.", file=sys.stderr)
        return 130
    except Exception as exc:
        if not log.handlers:
            logging.basicConfig(level=logging.INFO, format="%(levelname)s | %(message)s")
        log.error("%s", exc)
        log.debug("Traceback:", exc_info=True)
        return 1
