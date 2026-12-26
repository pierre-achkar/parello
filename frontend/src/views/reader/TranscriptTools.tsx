import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useCopy } from "../../components/DictationSheet";
import { CopyIcon, TransformIcon } from "../../icons";
import { speakerClass } from "./SpeakerChips";
import { useMenu } from "./useMenu";

const SearchGlyph = () => (
  <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9" viewBox="0 0 24 24" width="16"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
);

interface Props {
  query: string;
  onQuery: (query: string) => void;
  speakers: string[];
  slots: ReadonlyMap<string, number>;
  /** The only speaker shown, or "" for all. */
  who: string;
  onWho: (name: string) => void;
  /** What Copy puts on the clipboard. */
  text: string;
  /** Left out when this transcript cannot be polished. */
  polish?: { busy: boolean; done: boolean; run: () => void; /** Why polishing is not possible. */ blocked?: string };
}

/** A search button that turns into a field. */
export function FindTool({ label, query, onQuery }: { label: string; query: string; onQuery: (query: string) => void }) {
  // Open again with its text after a visit to the other tab.
  const [searchOpen, setSearchOpen] = useState(query !== "");
  const search = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);

  function openSearch() {
    flushSync(() => setSearchOpen(true));
    search.current?.focus();
  }
  function closeSearch() {
    flushSync(() => { setSearchOpen(false); onQuery(""); });
    searchButton.current?.focus();
  }

  return searchOpen ? (
    <div className="rt-search">
      <SearchGlyph />
      <input ref={search} type="search" aria-label={label} placeholder={label} value={query}
             autoCorrect="off" autoCapitalize="off" spellCheck={false}
             onChange={(event) => onQuery(event.target.value)}
             onKeyDown={(event) => {
               if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
               event.preventDefault();
               closeSearch();
             }} />
      <button className="rt-icon is-small" type="button" aria-label="Close search" onClick={closeSearch}>
        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </div>
  ) : (
    <button ref={searchButton} className="rt-icon" type="button" aria-label={label} title={label} onClick={openSearch}>
      <SearchGlyph />
    </button>
  );
}

export function CopyTool({ label, copied, onCopy }: { label: string; copied: boolean; onCopy: () => void }) {
  return (
    <button className="rt-icon" type="button" aria-label={copied ? "Copied" : label} title={label} onClick={onCopy}>
      {copied
        ? <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2" viewBox="0 0 24 24" width="16"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        : <CopyIcon size={16} />}
    </button>
  );
}

export function TranscriptTools({ query, onQuery, speakers, slots, who, onWho, text, polish }: Props) {
  const [copied, copy] = useCopy(text);

  const polishLabel = polish?.busy ? "Polishing…" : polish?.done ? "Polish again" : "Polish transcript";
  return (
    <div className="rt-tools" role="toolbar" aria-label="Transcript tools">
      <FindTool label="Find in transcript" query={query} onQuery={onQuery} />
      {speakers.length > 0 && <SpeakerFilter speakers={speakers} slots={slots} who={who} onWho={onWho} />}
      <span className="rt-sep" aria-hidden="true" />
      <CopyTool label="Copy transcript" copied={copied} onCopy={copy} />
      {polish && (
        <button className={`rt-icon${polish.done ? " is-active" : ""}`} type="button" aria-label={polishLabel} title={polish.blocked ?? polishLabel}
                // Not `disabled`, so that the hover text and keyboard focus still work.
                aria-disabled={polish.blocked ? true : undefined}
                disabled={polish.busy} onClick={polish.blocked ? undefined : polish.run}>
          <TransformIcon size={16} />
        </button>
      )}
    </div>
  );
}

function SpeakerFilter({ speakers, slots, who, onWho }: Pick<Props, "speakers" | "slots" | "who" | "onWho">) {
  const { open, toggle, close, trigger, root } = useMenu();
  const option = (name: string, dot: string) => (
    <button key={name} className="rt-menu-item" type="button" role="menuitemradio" aria-checked={who === name}
            onClick={() => { close(); onWho(name); }}>
      <span className={`rt-dot ${dot}`} aria-hidden="true" />
      <span>{name || "All speakers"}</span>
      {who === name && <svg className="rt-check" aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2" viewBox="0 0 24 24" width="14"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>}
    </button>
  );
  return (
    <div className="rt-filter" {...root}>
      <button ref={trigger} className={`rt-icon${who ? " is-active" : ""}${open ? " is-open" : ""}`} type="button"
              aria-haspopup="menu" aria-expanded={open} aria-label={who ? `Filter by speaker: ${who}` : "Filter by speaker"}
              title="Filter by speaker" onClick={toggle}>
        <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9" viewBox="0 0 24 24" width="16"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
        <span className="rt-badge" aria-hidden="true" />
      </button>
      {open && (
        <>
          <div className="rt-scrim" onClick={close} />
          <div className="rt-menu" role="menu" aria-label="Filter by speaker">
            <div className="rt-menu-label">Show speaker</div>
            {option("", "rt-dot--all")}
            <div className="rt-menu-sep" />
            {speakers.map((name) => option(name, speakerClass(slots.get(name))))}
          </div>
        </>
      )}
    </div>
  );
}
