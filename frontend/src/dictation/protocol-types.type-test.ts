import type { ServerEventEnvelope } from "./types";

const completeResult: ServerEventEnvelope = {
  version: 1,
  session_id: "00000000-0000-4000-8000-000000000001",
  seq: 0,
  type: "result",
  payload: {
    raw_text: "hello",
    final_text: "Hello.",
    model_id: "local-test-model",
    language: { status: "detected", code: "en" },
    timing_ms: { transcription: 25, cleanup: null, total: 25 },
    cleanup_status: "skipped",
  },
};
void completeResult;

// @ts-expect-error A result event cannot use an arbitrary JSON object payload.
const incompleteResult: ServerEventEnvelope = {
  version: 1,
  session_id: "00000000-0000-4000-8000-000000000001",
  seq: 0,
  type: "result",
  payload: {},
};
void incompleteResult;
