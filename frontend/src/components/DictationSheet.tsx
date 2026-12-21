/** One saved dictation: the cleaned text, what was heard, and the changes between them. */

import { useState, type ReactNode } from "react";

import type { DictationHistoryItem } from "../dictation/types";
import { wordDiff } from "../dictation/wordDiff";
import { dayLabel, durationLabel, pasteLabel } from "../format";
import { Modal } from "./ui/Modal";

type View = "clean" | "orig" | "diff";

interface Props {
  item: DictationHistoryItem | null;
  onClose: () => void;
  /** `text` is what the shown view stands for: the original, else the saved text. */
  footer: (view: View, text: string) => ReactNode;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function languageName(code: string | null): string {
  if (!code || code === "auto") return "";
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; }
  catch { return code; }
}

export function DictationSheet({ item, ...props }: Props) {
  return item && <Sheet key={item.id} item={item} {...props} />;
}

function Sheet({ item, onClose, footer }: Props & { item: DictationHistoryItem }) {
  const [chosen, setView] = useState<View>("clean");
  const cleaned = item.cleanup_status === "completed";
  const view = cleaned ? chosen : "orig";
  const text = view === "orig" ? item.raw_text : item.final_text;
  const time = Date.parse(item.created_at);
  const meta = [
    Number.isNaN(time) ? "" : `${dayLabel(time)}, ${clock.format(time)}`,
    durationLabel(item.duration_s),
    languageName(item.language),
  ].filter(Boolean).join(" · ");
  const option = (value: View, label: string) => (
    <button type="button" aria-pressed={view === value} disabled={value !== "orig" && !cleaned}
            onClick={() => setView(value)}>{label}</button>
  );

  return (
    <Modal open onClose={onClose} title="Dictation" size="compact" className="dict-sheet"
           headerAction={<button type="button" className="list-btn is-primary" onClick={onClose}>Done</button>}>
      <div className="dict-sheet__body">
        <div className="dict-sheet__meta">{meta}</div>
        <div className="sheet-seg" role="group" aria-label="Which version">
          {option("clean", "Cleaned")}
          {option("orig", "Original")}
          {option("diff", "Changes")}
        </div>
        <p className="dict-sheet__text" dir="auto">
          {view === "diff"
            ? wordDiff(item.raw_text, item.final_text).map((part, index) => part.kind === "same"
              ? <span key={index}>{part.text}</span>
              : part.kind === "del"
                ? <del key={index} className="diff-del">{part.text}</del>
                : <ins key={index} className="diff-ins">{part.text}</ins>)
            : text}
        </p>
        <div className="dict-sheet__meta">
          {item.paste_status === "verified" ? "Typed where your cursor was" : pasteLabel(item)}
          {cleaned && " · Cleaned up on this Mac"}
        </div>
        <div className="dict-sheet__foot">{footer(view, text)}</div>
      </div>
    </Modal>
  );
}
