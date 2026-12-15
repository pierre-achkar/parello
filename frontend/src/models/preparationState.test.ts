import { expect, it } from "vitest";

import type { ModelPreparation } from "../types";
import { projectPreparation } from "./preparationState";

const preparation = (patch: Partial<ModelPreparation> = {}): ModelPreparation => ({
  status: "downloading",
  backend: "parakeet",
  model: "mlx-community/parakeet-tdt-0.6b-v3",
  error: null,
  request_id: "r1",
  role: "live",
  revision: null,
  phase: "downloading",
  downloaded_bytes: null,
  total_bytes: null,
  bytes_per_sec: null,
  ...patch,
});

it("keeps unknown byte progress indeterminate", () => {
  const state = projectPreparation(preparation());
  expect(state.fraction).toBeNull();
  expect(state.etaSeconds).toBeNull();
  expect(state.canCancel).toBe(true);
});

it("clamps measured progress and derives ETA only from a measured rate", () => {
  expect(projectPreparation(preparation({
    downloaded_bytes: 150,
    total_bytes: 100,
    bytes_per_sec: 25,
  }))).toMatchObject({ fraction: 1, etaSeconds: 0 });
  expect(projectPreparation(preparation({
    downloaded_bytes: 20,
    total_bytes: 100,
    bytes_per_sec: 0,
  })).etaSeconds).toBeNull();
});

it("normalizes legacy downloads and exposes retry after failure", () => {
  expect(projectPreparation({
    status: "downloading", backend: "parakeet", model: "parakeet", error: null,
  })).toMatchObject({ label: "Preparing model…", busy: true, fraction: null, canCancel: false });
  expect(projectPreparation(preparation({ status: "failed", phase: "failed", error: "Offline" })))
    .toMatchObject({ label: "Preparation failed", busy: false, canRetry: true, canCancel: false });
});

it("keeps verification visible as a distinct step before readiness", () => {
  expect(projectPreparation(preparation({ phase: "checking" })))
    .toMatchObject({ label: "Verifying model files…", busy: true, canCancel: true });
});
