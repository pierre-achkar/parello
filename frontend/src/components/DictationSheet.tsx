/** One saved dictation: the cleaned text, what was heard, and the changes between them. */

import { useState, type ReactNode } from "react";

import type { DictationHistoryItem } from "../dictation/types";
import { wordDiff } from "../dictation/wordDiff";
import { dayLabel, durationLabel, pasteLabel } from "../format";
import { Modal } from "./ui/Modal";
import { toast } from "./ui/Toast";

type View = "clean" | "orig" | "diff";

interface Props {
  item: DictationHistoryItem | null;
  onClose: () => void;
  /** `text` is what the shown view stands for: the original, else the cleaned or saved text. */
  footer: (view: View, text: string) => ReactNode;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function languageName(code: string | null): string {
  if (!code || code === "auto") return "";
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; }
  catch { return code; }
}

/** `text` can also be a function that fetches it. */
export function useCopy(text: string | (() => Promise<string>), failed = "Could not copy. Select the text and copy it manually.") {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(typeof text === "string" ? text : await text());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast(failed, true);
    }
  }
  return [copied, () => void copy()] as const;
}

export function CopyButton({ text }: { text: string }) {
  const [copied, copy] = useCopy(text);
  return <button type="button" className="list-btn" onClick={copy}>{copied ? "Copied" : "Copy"}</button>;
}

/** True when there is a cleaned version, also while the original is in use. */
export const isCleaned = (item: DictationHistoryItem) => item.cleanup_status === "completed" || item.cleaned_text != null;

export function DictationSheet({ item, ...props }: Props) {
  return item && <Sheet key={item.id} item={item} {...props} />;
}

function Sheet({ item, onClose, footer }: Props & { item: DictationHistoryItem }) {
  const [chosen, setView] = useState<View>("clean");
  const cleaned = isCleaned(item);
  const cleanedText = item.cleaned_text ?? item.final_text;
  const view = cleaned ? chosen : "orig";
  // Never cleaned: what was typed, which inserts and vocabulary may have changed.
  const text = !cleaned ? item.final_text || item.raw_text : view === "orig" ? item.raw_text : cleanedText;
  const time = Date.parse(item.created_at);
  const meta = [
    Number.isNaN(time) ? "" : `${dayLabel(time)}, ${clock.format(time)}`,
    durationLabel(item.duration_s),
    languageName(item.language),
  ].filter(Boolean).join(" · ");
  const option = (value: View, label: string) => (
    <button type="button" aria-pressed={view === value}
            onClick={() => setView(value)}>{label}</button>
  );

  return (
    <Modal open onClose={onClose} title="Dictation" size="compact" className="dict-sheet"
           headerAction={<button type="button" className="list-btn is-primary" onClick={onClose}>Done</button>}>
      <div className="dict-sheet__body">
        <div className="dict-sheet__meta">{meta}</div>
        {cleaned && <div className="sheet-seg" role="group" aria-label="Which version">
          {option("clean", "Cleaned")}
          {option("orig", "Original")}
          {option("diff", "Changes")}
        </div>}
        <p className="dict-sheet__text" dir="auto">
          {view === "diff"
            ? wordDiff(item.raw_text, cleanedText).map((part, index) => part.kind === "same"
              ? <span key={index}>{part.text}</span>
              : part.kind === "del"
                ? <del key={index} className="diff-del">{part.text}</del>
                : <ins key={index} className="diff-ins">{part.text}</ins>)
            : text}
        </p>
        <div className="dict-sheet__meta">
          {item.cleaned_text != null
            ? `${pasteLabel(item)} · The original is used in your history only`
            : `${item.paste_status === "verified" ? "Typed where your cursor was" : pasteLabel(item)}${cleaned ? " · Cleaned up on this Mac" : ""}`}
        </div>
        {!cleaned && (item.cleanup_warning || item.cleanup_status === "failed") && (
          <div className="list-sub is-warn" role="status">{item.cleanup_warning || "Cleanup failed. Your original text is safe."}</div>
        )}
        <div className="dict-sheet__foot">{footer(view, text)}</div>
      </div>
    </Modal>
  );
}
