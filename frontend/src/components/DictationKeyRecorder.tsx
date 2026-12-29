import { useEffect, useRef, useState, type ReactNode } from "react";

import { bindingFromCodes, bindingParts, FN_NOTE, PRESETS, reservedBinding } from "../dictation/binding";
import { Keycap } from "./ui/Keycap";

interface Props {
  /** The saved binding identifier, or null when the desktop app cannot report it. */
  value: string | null;
  onSave: (identifier: string) => Promise<unknown> | unknown;
  onClose: () => void;
  onOpenKeyboard?: () => Promise<unknown>;
  /** Shown below the presets. */
  children?: ReactNode;
}

/** Body and footer of the shortcut dialog: record or pick a key. It applies at once, so it can be tried below. */
export function DictationKeyRecorder({ value, onSave, onClose, onOpenKeyboard, children }: Props) {
  const [listening, setListening] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const held = useRef(new Set<string>());
  const root = useRef<HTMLDivElement>(null);
  /** What the shortcut was when the dialog opened, to go back to. */
  const original = useRef(value);
  const reserved = value !== null && reservedBinding(value);
  const name = (identifier: string) => bindingParts(identifier).join(" ");

  function stopListening() {
    held.current.clear();
    setListening(false);
  }

  function arm() {
    if (value === null || saving) return;
    held.current.clear();
    setError("");
    setListening(true);
  }

  const reservedMessage = (identifier: string) => `macOS already uses ${name(identifier)}. Pick something Parello can have to itself.`;

  async function pick(identifier: string) {
    stopListening();
    if (reservedBinding(identifier)) {
      setError(reservedMessage(identifier));
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(identifier);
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
      if ("error" in result) setError(result.error);
      else void pick(result.identifier);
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
  // The listeners live only while listening, and `onSave` does not change meaning in that time.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listening]);

  return (
    <>
      <div className="ed-body">
        <p className="ed-hint" style={{ margin: 0 }}>Click the key to change it, or pick one below. Hold it while you talk, or double-press it for hands-free.</p>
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
            {value !== null && !listening
              ? <span className="key-capture__keys">{bindingParts(value).map((part, index) => <Keycap key={`${part}-${index}`} className="is-big">{part}</Keycap>)}</span>
              : <span className="key-capture__hint">{value === null ? "Not available" : "Listening… press your shortcut now"}</span>}
          </div>
          {(error || reserved) && (
            <div className={`field-msg${error ? "" : " is-warn"}`} style={{ margin: 0 }} role="alert">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10.3 3.9 2.6 17.3A2 2 0 0 0 4.3 20.3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4.5" /><path d="M12 17v.01" /></svg>
              <span>{error || reservedMessage(value!)}</span>
            </div>
          )}
          <dl className="key-allowed">
            <dt>One key</dt><dd>fn, F1–F19, or one of ⌃ ⌥ ⇧ ⌘</dd>
            <dt>A combination</dt><dd>⌃ ⌥ ⇧ ⌘ with a letter, number or Space</dd>
          </dl>
          <div className="ed-field">
            <span className="ed-label">Or pick one</span>
            <div className="key-presets">
              {PRESETS.map((identifier) => (
                <button key={identifier} type="button" className={`key-preset${value === identifier ? " is-on" : ""}`} aria-pressed={value === identifier}
                  disabled={value === null || saving} onClick={() => void pick(identifier)}>{name(identifier)}</button>
              ))}
            </div>
          </div>
        </div>
        <p className="ed-hint" style={{ margin: 0 }}>Using another dictation app? Turn off its shortcut, or both will type.</p>
        {value === "fn" && (
          <p className="ed-hint" style={{ margin: 0 }}>
            {FN_NOTE}{" "}
            {onOpenKeyboard && <button type="button" className="list-btn is-plain" style={{ padding: 0 }} onClick={() => void openKeyboard()}>Open Keyboard</button>}
          </p>
        )}
        {children}
      </div>
      <div className="ed-foot">
        <span className="grow" />
        {original.current !== null && value !== original.current && !reservedBinding(original.current) && (
          <button type="button" className="list-btn" disabled={saving} onClick={() => void pick(original.current!)}>Back to {name(original.current)}</button>
        )}
        <button type="button" className="list-btn is-primary" onClick={onClose}>Done</button>
      </div>
    </>
  );
}
