import { expect, it } from "vitest";

import type { LocalModelInstall, ModelPreparation } from "../types";
import { installProgress, projectPreparation } from "./preparationState";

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
  })).toMatchObject({ label: "Getting the model ready…", busy: true, fraction: null, canCancel: false });
  expect(projectPreparation(preparation({ status: "failed", phase: "failed", error: "Offline" })))
    .toMatchObject({ label: "Download failed", busy: false, canRetry: true, canCancel: false });
});

it("keeps verification visible as a distinct step before readiness", () => {
  expect(projectPreparation(preparation({ phase: "checking" })))
    .toMatchObject({ label: "Checking the download…", busy: true, canCancel: true });
});

it("uses one set of words for a running Local AI install", () => {
  const install = (patch: Partial<LocalModelInstall> = {}): LocalModelInstall => ({
    state: "downloading", model: "llama3:8b", completed: 0, total: 0, message: "", ...patch,
  });
  expect(installProgress(install())).toBe("Downloading…");
  expect(installProgress(install({ completed: 1_480_000_000, total: 4_000_000_000 }))).toBe("Downloading… 37% of 4 GB");
  expect(installProgress(install({ state: "loading" }))).toBe("Loading the model…");
  expect(installProgress(install({ state: "cancelling" }))).toBe("Cancelling…");
  expect(installProgress(install({ state: "ready" }))).toBe("");
  expect(installProgress(null)).toBe("");
});
