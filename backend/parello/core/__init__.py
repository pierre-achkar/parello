"""The transcription engine.

Everything here is independent of how it is driven -- the CLIs, the job
worker and the API all call the same functions. `pipeline` is the entry
point; the rest are the pieces it composes.
"""
