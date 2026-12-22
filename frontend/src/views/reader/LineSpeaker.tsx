import { useEffect, useRef, useState } from "react";

/** The speaker name on a transcript line, as a button that opens a menu of
 *  the other speakers plus a new one. Events stop here so picking a speaker
 *  never also seeks the line. */
export function LineSpeaker({ speaker, speakers, onPick }: {
  speaker: string;
  speakers: string[];
  onPick: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const pick = (name: string) => { setOpen(false); onPick(name); };
  const root = useRef<HTMLSpanElement>(null);
  // A click anywhere else closes the menu. Not onBlur: Safari does not focus a clicked button.
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return (
    <span className="line-speaker" ref={root}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") setOpen(false);
          }}>
      <button type="button" className="who" aria-label="Change speaker for this line"
              aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {speaker}
      </button>
      {open && (
        <span role="menu" aria-label="Speakers" className="line-speaker-menu">
          {speakers.filter((name) => name !== speaker).map((name) => (
            <button key={name} type="button" role="menuitem" onClick={() => pick(name)}>{name}</button>
          ))}
          <button type="button" role="menuitem" onClick={() => {
            const name = window.prompt("Name for the new speaker")?.trim();
            if (name) pick(name);
            else setOpen(false);
          }}>New speaker…</button>
        </span>
      )}
    </span>
  );
}
