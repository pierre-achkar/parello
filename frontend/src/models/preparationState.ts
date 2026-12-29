import type { LocalModelInstall, ModelPreparation } from "../types";

// Adapted from Handy's download-state priority and unknown-rate handling:
// cjpais/Handy src/lib/models/downloadState.ts @ 7bfb2e2c934b798bcf6e3627653aed2439996f89.

/** Shown next to a model download's progress: quitting stops the download, closing the window does not. */
export const KEEP_RUNNING = "Don’t quit Parello until the download finishes. Closing the window is fine.";
/** The same warning where there is little room: the sidebar. */
export const KEEP_RUNNING_SHORT = "Don’t quit Parello";
/** Decimal GB, like the free space, rounded up so that a model never looks smaller than it is. */
export const sizeGb = (bytes: number) => Math.ceil(bytes / 1e8) / 10;
/** What a running Local AI install says, in every place that shows one. */
export function installProgress(install: LocalModelInstall | null | undefined): string {
  return install?.state === "downloading"
    ? `Downloading…${install.total > 0 ? ` ${Math.floor(install.completed / install.total * 100)}% of ${sizeGb(install.total)} GB` : ""}`
    : install?.state === "cancelling" ? "Cancelling…"
    : install?.state === "loading" ? "Loading the model…" : "";
}

export type PreparationDisplay = {
  label: string;
  busy: boolean;
  canCancel: boolean;
  canRetry: boolean;
  fraction: number | null;
  etaSeconds: number | null;
};

const PHASE_LABELS: Partial<Record<NonNullable<ModelPreparation["phase"]>, string>> = {
  connecting: "Connecting…",
  downloading: "Downloading…",
  checking: "Checking the download…",
  cancelling: "Cancelling…",
};

export function isPreparationBusy(value: ModelPreparation | null | undefined): boolean {
  if (!value || value.status !== "downloading") return false;
  return value.phase !== "cancelled" && value.phase !== "failed" && value.phase !== "ready";
}

export function projectPreparation(value: ModelPreparation): PreparationDisplay {
  const busy = isPreparationBusy(value);
  const downloaded = value.downloaded_bytes;
  const total = value.total_bytes;
  const rate = value.bytes_per_sec;
  const hasMeasuredSize = typeof downloaded === "number" && Number.isFinite(downloaded)
    && downloaded >= 0 && typeof total === "number" && Number.isFinite(total) && total > 0;
  const fraction = hasMeasuredSize ? Math.min(1, Math.max(0, downloaded / total)) : null;
  const etaSeconds = hasMeasuredSize && typeof rate === "number" && Number.isFinite(rate) && rate > 0
    ? Math.max(0, (total - downloaded) / rate)
    : null;

  let label = value.phase ? PHASE_LABELS[value.phase] ?? "Not downloaded" : "Not downloaded";
  if (value.status === "ready" || value.phase === "ready") label = "Ready";
  else if (value.status === "failed" || value.phase === "failed") label = "Download failed";
  else if (value.phase === "cancelled") label = "Cancelled";
  else if (busy && !value.phase) label = "Getting the model ready…";
  else if (value.status === "downloading" && (!value.phase || !PHASE_LABELS[value.phase])) label = "Getting the model ready…";

  return {
    label,
    busy,
    canCancel: busy && Boolean(value.request_id) && value.phase !== "cancelling",
    canRetry: value.status === "failed" || value.phase === "cancelled",
    fraction,
    etaSeconds,
  };
}
