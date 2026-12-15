"""One module per slice of the HTTP surface.

`results` and `jobs` share the `/api/jobs` prefix but are split by what they
do: `jobs` queues and mutates the queue, `results` reads what a finished run
produced. `brief` shares the same prefix again, for the one write that isn't
a rename: generating and reading the meeting brief.
"""

from . import (brief, brief_templates, dictionary, dictation, dictation_history, dictation_model_setup, dictation_prefs,
               insights, jobs, live, local_models, meta, models, polish, results, settings, snippets, transforms)

ALL = (meta.router, settings.router, dictionary.router, snippets.router, insights.router,
       jobs.router, results.router, brief.router, polish.router, brief_templates.router, live.router, dictation.router,
       dictation_history.router, dictation_model_setup.router, dictation_prefs.router, transforms.router,
       models.router, local_models.router)

__all__ = ["ALL", "brief", "brief_templates", "dictionary", "dictation", "dictation_history", "dictation_model_setup", "dictation_prefs",
           "snippets",
           "insights", "jobs", "live", "local_models", "meta", "models", "polish", "results", "settings", "transforms"]
