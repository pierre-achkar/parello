# Dictation protocol v1

`fixtures.json` is the shared contract for the Python, Swift and TypeScript implementations. Update the fixture and all implementations together when changing v1.

Control and event envelopes contain exactly `version`, `session_id`, `seq`, `type` and `payload`. Version and sequence values must use JSON integer tokens; values such as `1.0` are invalid even when mathematically integral. Session IDs use the standard 36-character hyphenated UUID form (hexadecimal case is accepted).

Transport code must validate incoming bytes through `CommandEnvelope.decode` or `EventEnvelope.decode`. Direct `JSONDecoder` calls enforce envelope semantics but cannot enforce the encoded byte limit or preserve the original numeric token spelling.

Sequence numbers increase per session and transport direction and are limited to `0...9007199254740991`. The binary PCM header reserves an unsigned 64-bit little-endian field for `seq`, but values above this shared limit are rejected so JSON and binary paths have the same exact range in JavaScript, Python and Swift.

The reducer consumes semantic events, not every transport message. `loading` acknowledgements, accepted audio frames while capturing, and `transcribing` acknowledgements are idempotent. The first accepted audio frame moves `ready` to `capturing`; later frames keep the session there. The backend owns preparation and transcription events. The native controller owns insertion delivery: a result moves to `inserting`, and its `inserted` acknowledgement completes the session. Cancellation and error are terminal-safe, and terminal sessions absorb late events.
