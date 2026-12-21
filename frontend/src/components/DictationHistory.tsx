/** The dictation history: day groups of rows, each opening a sheet. */
import { useEffect, useRef, useState } from "react";

import type { DictationHistoryItem } from "../dictation/types";
import { dayLabel, durationLabel, recency, RECENCY_LABEL, type Recency } from "../format";
import { CheckIcon, CopyIcon, MicIcon, SearchIcon, TrashIcon } from "../icons";
import { CopyButton, DictationSheet, isCleaned, languageName, useCopy } from "./DictationSheet";
import { deletePending, deleteWithUndo, ignoreRepeat, toast, useHiddenIds } from "./ui/Toast";

interface Props {
  items: DictationHistoryItem[];
  /** All saved dictations, without those waiting to be deleted. */
  total: number | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  searchInput: string;
  query: string;
  emptyDescription: string;
  nextCursor: string | null;
  onSearch: (text: string) => void;
  onLoadMore: () => void;
  onDelete: (id: string) => Promise<void>;
  onRetryCleanup: (id: string) => Promise<DictationHistoryItem>;
  onUseOriginal: (id: string) => Promise<DictationHistoryItem>;
  onUseCleaned: (id: string) => Promise<DictationHistoryItem>;
  onReload: () => void;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const savedText = (item: DictationHistoryItem) => item.final_text || item.raw_text;
/** The prototype's "18 Dec", with the year when it is another one. */
const olderDate = (time: number) => new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: new Date(time).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
}).format(time);
const fail = (reason: unknown, fallback: string) => toast(reason instanceof Error ? reason.message : fallback, true);

function Row({ item, open, retrying, onOpen, onRetry, onDelete }: {
  item: DictationHistoryItem;
  open: boolean;
  retrying: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onDelete: (button: HTMLButtonElement) => void;
}) {
  const [copied, copy] = useCopy(savedText(item));
  const cleaned = isCleaned(item);
  const raw = !cleaned && item.cleanup_status !== "pending";
  const time = Date.parse(item.created_at);
  const at = Number.isNaN(time) ? "" : clock.format(time);
  const meta = [durationLabel(item.duration_s), languageName(item.language), cleaned ? "Cleaned" : ""]
    .filter(Boolean).join(" · ");

  return (
    <article className={`list-row dc-row${open ? " is-open" : ""}`} tabIndex={0} data-id={item.id}
      aria-label={`Dictation from ${at ? `${dayLabel(time)}, ${at}` : "unknown time"}`}
      onClick={(event) => {
        if ((event.target as Element).closest("button")) return;
        event.currentTarget.focus(); // so closing the sheet comes back here
        onOpen();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        if (!event.repeat) onOpen();
      }}>
      <span className="dc-row__ico"><MicIcon size={15} /></span>
      <div className="list-grow">
        <p className="list-title dc-row__text" dir="auto">{savedText(item) || "No transcript text was returned."}</p>
        <div className="list-sub dc-row__meta">
          <span>{meta}</span>
          {raw && <span className="pill pill--warn">Not cleaned</span>}
          {item.cleaned_text != null && <span className="dc-tag">Original used</span>}
          {item.cleanup_status === "pending" && <span role="status">Cleaning up…</span>}
        </div>
        {item.cleanup_warning
          ? <div className="list-sub is-warn" role="status">{item.cleanup_warning}</div>
          : item.cleanup_status === "failed" && <div className="list-sub is-error">Cleanup failed. Your raw text is safe.</div>}
      </div>
      {raw && !!item.raw_text.trim() && (retrying ? (
        <span className="list-btn is-busy dc-retry" role="status"><span className="spin" />Cleaning…</span>
      ) : (
        <button type="button" className="list-btn dc-retry" onClick={(event) => {
          event.currentTarget.closest("article")?.focus(); // the button is about to go
          onRetry();
        }}>Retry cleanup</button>
      ))}
      <div className="dc-row__acts">
        <button type="button" className="list-btn is-icon" aria-label="Copy" title="Copy" onClick={copy}>
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={15} />}
        </button>
        <button type="button" className="list-btn is-icon" aria-label="Delete" title="Delete" data-delete
          onKeyDown={ignoreRepeat} onClick={(event) => onDelete(event.currentTarget)}><TrashIcon size={15} /></button>
      </div>
      <span className="dc-row__time">{at && recency(time) === "older" ? `${olderDate(time)}, ${at}` : at}</span>
      <span className="dc-row__chev">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
             strokeLinecap="round" strokeLinejoin="round"><path d="m9 6 6 6-6 6" /></svg>
      </span>
      <span className="list-sr-only" aria-live="polite">{copied ? "Transcript copied." : ""}</span>
    </article>
  );
}

export function DictationHistory({
  items, total, loading, loadingMore, error, searchInput, query, emptyDescription, nextCursor,
  onSearch, onLoadMore, onDelete, onRetryCleanup, onUseOriginal, onUseCleaned, onReload,
}: Props) {
  const [openID, setOpenID] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  /** Said to screen readers when a toast would end an Undo. */
  const [said, setSaid] = useState("");
  const section = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** Takes the keyboard once the sheet has closed after a delete. */
  const focusNext = useRef<HTMLElement | null>(null);
  const hidden = useHiddenIds();
  const visible = items.filter((item) => !hidden.has(`dictation:${item.id}`));
  const openItem = visible.find((item) => item.id === openID) ?? null;

  /** A toast would end the Undo of a waiting delete, so only say it then. */
  const flash = (text: string) => { if (deletePending()) setSaid(text); else toast(text); };
  // Rendered inside the sheet while it is open, as the rest of the page is hidden from screen readers then.
  const announcer = <span className="list-sr-only" aria-live="polite">{said}</span>;
  useEffect(() => { setSaid(""); }, [openID]);

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);

  // The open dictation is gone: close for good, so it cannot reopen by itself.
  useEffect(() => {
    if (openID === null || openItem) return;
    setOpenID(null);
    searchRef.current?.focus();
  }, [openID, openItem]);

  useEffect(() => {
    if (openID !== null) return;
    focusNext.current?.focus();
    focusNext.current = null;
  });

  /** The next one, else the previous one, else the search. */
  const neighbour = (all: HTMLElement[], at: number) => all[at + 1] ?? all[at - 1] ?? searchRef.current;
  const find = (selector: string) => [...section.current!.querySelectorAll<HTMLElement>(selector)];
  const remove = (item: DictationHistoryItem) =>
    deleteWithUndo(`dictation:${item.id}`, savedText(item), () => onDelete(item.id));

  async function retry(id: string) {
    setSaid(""); // so the same words are announced again
    setRetrying((current) => new Set([...current, id]));
    try {
      const updated = await onRetryCleanup(id);
      if (updated.cleanup_status === "completed") {
        flash(updated.final_text === updated.raw_text ? "Cleaned up. Nothing needed changing" : "Cleaned up");
      }
    } catch (reason) {
      fail(reason, "Cleanup could not be retried.");
    } finally {
      setRetrying((current) => new Set([...current].filter((other) => other !== id)));
    }
  }

  async function switchVersion(item: DictationHistoryItem) {
    const back = item.cleaned_text != null;
    try {
      await (back ? onUseCleaned : onUseOriginal)(item.id);
      flash(back ? "Cleaned text is used again" : "Original text is used");
    } catch (reason) {
      fail(reason, back ? "The cleaned text could not be restored." : "The original could not be restored.");
    }
  }

  const groups = new Map<Recency, DictationHistoryItem[]>();
  for (const item of visible) {
    const when = recency(Date.parse(item.created_at) || 0);
    groups.set(when, [...(groups.get(when) ?? []), item]);
  }
  const empty = !loading && !error && visible.length === 0 && !nextCursor;

  return (
    <section ref={section} className="dc-history" aria-labelledby="dictation-history-title" aria-busy={loading}>
      <div className="dc-hist-head">
        <h2 className="list-heading" id="dictation-history-title">History</h2>
        {total != null && <span className="tool-count">{total} {total === 1 ? "dictation" : "dictations"}</span>}
        <span className="grow" />
        <label className="list-search dc-search">
          <SearchIcon size={15} />
          <input ref={searchRef} aria-label="Search your dictations" placeholder="Search your dictations" type="search"
            value={searchInput} onChange={(event) => onSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && searchInput) {
                event.preventDefault();
                onSearch("");
              }
            }} />
          <kbd aria-hidden="true">⌘K</kbd>
        </label>
      </div>

      {loading && visible.length === 0 && (
        <div className="list-group list-loading" role="status" aria-label="Loading dictations">
          <span /><span /><span />
        </div>
      )}

      {!loading && error && visible.length === 0 && (
        <div className="list-group"><div className="list-empty is-error" role="alert">
          <div className="list-title">Couldn’t load your dictations</div>
          <div>{error}</div>
          <button className="list-btn" type="button" onClick={onReload}>Try again</button>
        </div></div>
      )}

      {[...groups].map(([when, group]) => (
        <div key={when} className={`day-group day-group--${when}`}>
          <h3 className="list-caption">{RECENCY_LABEL[when]}</h3>
          <div className="list-group" style={{ marginTop: 6 }}>
            {group.map((item) => (
              <Row key={item.id} item={item} open={item.id === openID} retrying={retrying.has(item.id)}
                onOpen={() => setOpenID(item.id)} onRetry={() => void retry(item.id)}
                onDelete={(button) => {
                  const buttons = find("[data-delete]");
                  neighbour(buttons, buttons.indexOf(button))?.focus();
                  remove(item);
                }} />
            ))}
          </div>
        </div>
      ))}

      {empty && <p className="list-empty">{query ? `No dictation matches “${query}”.` : emptyDescription}</p>}
      {error && visible.length > 0 && <p className="list-caption is-error" role="alert">{error}</p>}
      {nextCursor && (
        <button className="list-btn list-more" type="button" disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}

      {openID === null && announcer}
      <DictationSheet
        item={openItem}
        onClose={() => setOpenID(null)}
        footer={(_view, text) => openItem && (
          <>
            <button type="button" className="list-btn is-icon" aria-label="Delete" title="Delete" onKeyDown={ignoreRepeat}
              onClick={() => {
                const rows = find("article");
                focusNext.current = neighbour(rows, rows.findIndex((row) => row.dataset.id === openItem.id));
                setOpenID(null);
                remove(openItem);
              }}><TrashIcon size={15} /></button>
            <span className="grow" />
            {isCleaned(openItem) && (
              <button type="button" className="list-btn is-plain" onClick={() => void switchVersion(openItem)}>
                {openItem.cleaned_text != null ? "Use cleaned" : "Use original"}
              </button>
            )}
            <CopyButton key={text} text={text} />
            {announcer}
          </>
        )}
      />
    </section>
  );
}
