import { useEffect, useState } from "react";

import { CheckIcon, CopyIcon, TrashIcon } from "../icons";
import type { DictationHistoryItem } from "../dictation/types";
import { wordDiff } from "../dictation/wordDiff";

interface Props {
  items: DictationHistoryItem[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  query: string;
  emptyDescription: string;
  nextCursor: string | null;
  onLoadMore: () => void;
  onDelete: (id: string) => Promise<void>;
  onRetryCleanup: (id: string) => Promise<DictationHistoryItem>;
  onUseOriginal: (id: string) => Promise<DictationHistoryItem>;
  onReload: () => void;
}

function dayGroup(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Earlier";
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((startToday.getTime() - startDate.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  return new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" }).format(date);
}

function timeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
}

function durationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${Math.round(seconds)} sec`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return remainder ? `${minutes} min ${remainder} sec` : `${minutes} min`;
}

function pasteLabel(item: DictationHistoryItem): string {
  switch (item.paste_status) {
    case "verified": return "Inserted (verified)";
    case "dispatched": return "Sent, unverified";
    case "skipped": return "Not inserted";
    case "failed": return "Insertion failed";
    default: return "Outcome unavailable";
  }
}

function ResultCard({
  item,
  onDelete,
  onRetryCleanup,
  onUseOriginal,
}: {
  item: DictationHistoryItem;
  onDelete: (id: string) => Promise<void>;
  onRetryCleanup: (id: string) => Promise<DictationHistoryItem>;
  onUseOriginal: (id: string) => Promise<DictationHistoryItem>;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [showChanges, setShowChanges] = useState(false);
  const [copied, setCopied] = useState(false);
  const cleaned = item.cleanup_status === "completed";
  const mainText = cleaned ? item.final_text : (item.final_text || item.raw_text);
  const hasRawVersion = item.raw_text !== item.final_text;
  const visibleText = showRaw ? item.raw_text : mainText;

  useEffect(() => {
    if (cleaned) setShowRaw(false);
  }, [cleaned, item.final_text]);

  async function copy() {
    setActionError(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
      await navigator.clipboard.writeText(visibleText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setActionError("Could not copy. Select the transcript text and copy it manually.");
    }
  }

  async function retryCleanup() {
    setActionError(null);
    setRetrying(true);
    try {
      await onRetryCleanup(item.id);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "Cleanup could not be retried.");
    } finally {
      setRetrying(false);
    }
  }

  async function useOriginal() {
    setActionError(null);
    try {
      await onUseOriginal(item.id);
      setShowChanges(false);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "The original could not be restored.");
    }
  }

  async function remove() {
    if (!window.confirm("Delete this saved transcript? This only removes its local history entry.")) return;
    setActionError(null);
    try {
      await onDelete(item.id);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "The transcript could not be deleted.");
    }
  }

  return (
    <article className="list-row" aria-label={`Dictation from ${timeLabel(item.created_at) || "unknown time"}`}>
      <div className="list-grow">
        <p className="list-title is-wrap" dir="auto"
           aria-label={cleaned && !showRaw ? "Cleaned transcript" : "Original transcript"}>
          {showChanges && cleaned && hasRawVersion
            ? wordDiff(item.raw_text, item.final_text).map((part, index) => part.kind === "same"
              ? <span key={index}>{part.text}</span>
              : part.kind === "del"
                ? <del key={index} className="diff-del">{part.text}</del>
                : <ins key={index} className="diff-ins">{part.text}</ins>)
            : visibleText || "No transcript text was returned."}
        </p>
        {showChanges && cleaned && hasRawVersion && (
          <div className="list-sub">
            Use original changes History only; text already inserted in another app stays as it is.
          </div>
        )}
        <div className="list-sub">
          <time dateTime={item.created_at}>{timeLabel(item.created_at)}</time>
          {durationLabel(item.duration_s) && <span> · {durationLabel(item.duration_s)}</span>}
          {" · "}<span className={item.paste_status === "verified" ? "" : "is-warn"}>{pasteLabel(item)}</span>
        </div>
        <div className="list-sub">
          <span>{item.language || "Language detected"}</span>
          {" · "}<span>{item.backend || "On-device speech recognition"}</span>
          {item.cleanup_model && <>{" · "}<span>{cleaned ? "Cleaned with" : "Cleanup model:"} {item.cleanup_model}</span></>}
        </div>
        {item.cleanup_status === "pending" && <div className="list-sub" role="status">Cleaning up…</div>}
        {!cleaned && item.cleanup_status === "failed" && (
          <div className="list-sub is-error">Cleanup failed. Your raw text is safe.</div>
        )}
        {item.cleanup_warning && <div className="list-sub is-warn" role="status">{item.cleanup_warning}</div>}
        {actionError && <div className="list-sub is-error" role="alert">{actionError}</div>}
      </div>
      {hasRawVersion && (
        <button type="button" className="list-btn is-plain" aria-pressed={showRaw}
                onClick={() => setShowRaw((value) => !value)}>
          {showRaw ? "Show cleaned" : "Show original"}
        </button>
      )}
      {cleaned && hasRawVersion && (
        <>
          <button type="button" className="list-btn is-plain" aria-pressed={showChanges}
                  onClick={() => setShowChanges((value) => !value)}>
            {showChanges ? "Hide changes" : "Show changes"}
          </button>
          <button type="button" className="list-btn is-plain" onClick={() => void useOriginal()}>
            Use original
          </button>
        </>
      )}
      {!cleaned && item.cleanup_status !== "pending" && !!item.raw_text.trim() && (
        <button type="button" className="list-btn" disabled={retrying} onClick={retryCleanup}>
          {retrying ? "Cleaning…" : "Retry Cleanup"}
        </button>
      )}
      <button type="button" className="list-btn is-icon" aria-label={copied ? "Copied" : "Copy transcript"}
              title="Copy transcript" onClick={copy}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
      <button type="button" className="list-btn is-icon" aria-label="Delete transcript"
              title="Delete transcript" onClick={remove}>
        <TrashIcon />
      </button>
      <span className="list-sr-only" aria-live="polite">{copied ? "Transcript copied." : ""}</span>
    </article>
  );
}

export function DictationHistory({
  items,
  loading,
  loadingMore,
  error,
  query,
  emptyDescription,
  nextCursor,
  onLoadMore,
  onDelete,
  onRetryCleanup,
  onUseOriginal,
  onReload,
}: Props) {
  const groups = new Map<string, DictationHistoryItem[]>();
  for (const item of items) {
    const label = dayGroup(item.created_at);
    groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  const empty = !loading && !error && items.length === 0;

  return (
    <section aria-labelledby="dictation-history-title" aria-busy={loading}>
      <h2 className="list-heading" id="dictation-history-title">History</h2>

      {loading && items.length === 0 && (
        <div className="list-group list-loading" role="status" aria-label="Loading dictations">
          <span /><span /><span />
        </div>
      )}

      {!loading && error && items.length === 0 && (
        <div className="list-group"><div className="list-empty is-error" role="alert">
          <div className="list-title">Couldn’t load your dictations</div>
          <div>{error}</div>
          <button className="list-btn" type="button" onClick={onReload}>Try again</button>
        </div></div>
      )}

      {empty && (
        <div className="list-group"><div className="list-empty">
          <div className="list-title">{query ? "No dictations found" : "Nothing here yet"}</div>
          {query ? "Try another phrase or clear your search." : emptyDescription}
        </div></div>
      )}

      {[...groups.entries()].map(([label, group]) => (
        <div key={label}>
          <h3 className="list-caption">{label}</h3>
          <div className="list-group" style={{ marginTop: 6 }}>
            {group.map((item) => (
              <ResultCard key={item.id} item={item}
                onDelete={onDelete} onRetryCleanup={onRetryCleanup} onUseOriginal={onUseOriginal} />
            ))}
          </div>
        </div>
      ))}

      {error && items.length > 0 && <p className="list-caption is-error" role="alert">{error}</p>}
      {nextCursor && (
        <button className="list-btn list-more" type="button" disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </section>
  );
}
