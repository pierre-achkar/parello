import { useEffect, useRef, useState } from "react";

import { bindingFromCodes, bindingParts, FN_NOTE } from "../dictation/binding";
import { Keycap } from "./ui/Keycap";

interface Props {
  /** The saved binding identifier, or null when the desktop app cannot report it. */
  value: string | null;
  onSave: (identifier: string) => Promise<unknown> | unknown;
}

export function DictationKeyRecorder({ value, onSave }: Props) {
  const [listening, setListening] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const held = useRef(new Set<string>());
  const root = useRef<HTMLDivElement>(null);

  function stopListening() {
    held.current.clear();
    setListening(false);
  }

  async function save(identifier: string) {
    stopListening();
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

  // Listen on the window, not the button: WebKit on macOS does not focus a button on click,
  // so button-level key handlers would never fire.
  useEffect(() => {
    if (!listening) return;
    const onKeyDown = (event: KeyboardEvent) => {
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
      else void save(result.identifier);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) stopListening();
    };
    const onWindowBlur = () => stopListening();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  // save/stopListening only touch refs and state setters.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listening]);

  return (
    <div className="key-recorder" ref={root}>
      <div className="key-recorder__controls">
        <button
          type="button"
          className="key-recorder__key"
          aria-label={listening ? "Press a key…" : `Dictation key: ${value ? bindingParts(value).join(" ") : "not available"}. Change`}
          aria-pressed={listening}
          disabled={saving || value === null}
          onClick={() => { setListening(true); setError(""); held.current.clear(); }}
        >
          {listening
            ? "Press a key…"
            : value
              ? <span className="key-recorder__caps">{bindingParts(value).map((part, index) => <Keycap key={`${part}-${index}`}>{part}</Keycap>)}</span>
              : "Not available"}
        </button>
        {listening && (
          // WebKit may not report the fn key, so it can be chosen directly.
          <button type="button" className="list-btn" onClick={() => void save("fn")}>Use fn</button>
        )}
      </div>
      {error && <p className="list-caption is-error" role="alert">{error}</p>}
      {value === "fn" && !listening && <p className="list-caption">{FN_NOTE}</p>}
    </div>
  );
}
