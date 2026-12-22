import { useEffect, useRef, useState, type ReactNode } from "react";

import { bindingFromCodes, bindingParts, FN_NOTE, PRESETS, reservedBinding } from "../dictation/binding";
import { Keycap } from "./ui/Keycap";
import { toast } from "./ui/Toast";

interface Props {
  /** The saved binding identifier, or null when the desktop app cannot report it. */
  value: string | null;
  onSave: (identifier: string) => Promise<unknown> | unknown;
  onClose: () => void;
  onOpenKeyboard?: () => Promise<unknown>;
  /** Shown below the presets. */
  children?: ReactNode;
}

/** Body and footer of the shortcut dialog: record or pick a key, then confirm it. */
export function DictationKeyRecorder({ value, onSave, onClose, onOpenKeyboard, children }: Props) {
  const [listening, setListening] = useState(value !== null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const held = useRef(new Set<string>());
  const root = useRef<HTMLDivElement>(null);
  const chosen = draft ?? value;
  const reserved = chosen !== null && reservedBinding(chosen);
  const name = (identifier: string) => bindingParts(identifier).join(" ");

  function stopListening() {
    held.current.clear();
    setListening(false);
  }

  function arm() {
    if (value === null) return;
    held.current.clear();
    setError("");
    setListening(true);
  }

  function pick(identifier: string) {
    stopListening();
    setError("");
    setDraft(identifier);
  }

  async function save() {
    if (!draft) return;
    stopListening();
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      toast(`Hold ${name(draft)} to dictate`);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Parello could not save the dictation key.");
    } finally {
      setSaving(false);
    }
  }

  async function openKeyboard() {
    setError("");
    try { await onOpenKeyboard?.(); } catch (reason) {
      setError(reason instanceof Error ? reason.message : "System Settings could not be opened.");
    }
  }

  // Listen on the window, not the box: WebKit on macOS does not focus it on click,
  // so element-level key handlers would never fire.
  useEffect(() => {
    if (!listening) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Tab alone moves on through the dialog, so the keyboard is never trapped here.
      if (event.code === "Tab" && [...held.current].every((code) => code.startsWith("Shift"))) {
        stopListening();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "Escape") {
        stopListening();
        setError("");
        return;
      }
      // WebKit reports fn/globe as key "Fn" (code "Fn" or empty); keep it apart from ordinary keys.
      const isFn = event.key === "Fn" || event.code === "Fn" || event.code === "";
      if (!event.repeat) held.current.add(isFn ? "Fn" : event.code);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (held.current.size === 0) return;
      event.preventDefault();
      event.stopPropagation();
      // The first release commits whatever was held at that moment.
      const result = bindingFromCodes([...held.current]);
      stopListening();
      setDraft("error" in result ? null : result.identifier);
      if ("error" in result) setError(result.error);
    };
    const onElsewhere = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) stopListening();
    };
    const onWindowBlur = () => stopListening();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onElsewhere, true);
    window.addEventListener("focusin", onElsewhere, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onElsewhere, true);
      window.removeEventListener("focusin", onElsewhere, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  // stopListening only touches a ref and a state setter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listening]);

  return (
    <>
      <div className="ed-body">
        <p className="ed-hint" style={{ margin: 0 }}>Press the key or combination you want to hold while you talk. Double-press it for hands-free.</p>
        <div ref={root} style={{ display: "contents" }}>
          <div
            className={`key-capture${listening ? " is-armed" : ""}`}
            tabIndex={0}
            role="button"
            aria-label="Press a new shortcut"
            data-autofocus
            onClick={arm}
            onKeyDown={(event) => {
              if (listening || (event.key !== "Enter" && event.key !== " ")) return;
              event.preventDefault();
              arm();
            }}
          >
            {draft
              ? <span className="key-capture__keys">{bindingParts(draft).map((part, index) => <Keycap key={`${part}-${index}`} className="is-big">{part}</Keycap>)}</span>
              : <span className="key-capture__hint">{value === null ? "Not available" : listening ? "Listening… press your shortcut now" : "Click here, then press your shortcut"}</span>}
          </div>
          <div className="ed-field">
            <span className="ed-label">Or pick one</span>
            <div className="key-presets">
              {PRESETS.map((identifier) => (
                <button key={identifier} type="button" className={`key-preset${draft === identifier ? " is-on" : ""}`}
                  disabled={value === null || saving} onClick={() => pick(identifier)}>{name(identifier)}</button>
              ))}
            </div>
          </div>
        </div>
        {(error || reserved) && (
          <div className={`field-msg${error ? "" : " is-warn"}`} style={{ margin: 0 }} role="alert">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10.3 3.9 2.6 17.3A2 2 0 0 0 4.3 20.3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4.5" /><path d="M12 17v.01" /></svg>
            <span>{error || `macOS already uses ${name(chosen!)}. Pick something Parello can have to itself.`}</span>
          </div>
        )}
        {chosen === "fn" && (
          <p className="ed-hint" style={{ margin: 0 }}>
            {FN_NOTE}{" "}
            {onOpenKeyboard && <button type="button" className="list-btn is-plain" style={{ padding: 0 }} onClick={() => void openKeyboard()}>Open Keyboard</button>}
          </p>
        )}
        {children}
      </div>
      <div className="ed-foot">
        <span className="grow" />
        <button type="button" className="list-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="list-btn is-primary" disabled={!draft || reserved || saving} onClick={() => void save()}>Use this shortcut</button>
      </div>
    </>
  );
}
