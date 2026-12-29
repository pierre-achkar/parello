"""The background job queue behind the web UI.

Split three ways: `model` is the job record and the vocabulary around it,
`store` is the serial queue, and `worker` is the child process that runs one
job. Importers use this module and need not know which is which.
"""

from .model import (
    MAX_LOG_LINES,
    MODES,
    STAGE_LABELS,
    Job,
    estimate_seconds,
    new_job,
    recording_title,
    start_time,
)
from .store import JobStore
from .worker import collect_outputs

__all__ = [
    "MAX_LOG_LINES", "MODES", "STAGE_LABELS", "Job", "JobStore",
    "collect_outputs", "estimate_seconds", "new_job", "recording_title", "start_time",
]
