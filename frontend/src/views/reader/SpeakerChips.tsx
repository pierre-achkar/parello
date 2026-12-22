import { useRef, useState } from "react";
import { flushSync } from "react-dom";

/** Only four colours exist, so a fifth speaker and beyond reuse them in order
 *  (the ribbon, line names and chips all go through this). */
export const speakerClass = (slot: number | undefined) => `slot-${(slot ?? 0) % 4}`;

export function SpeakerChips({ speakers, slots, onRename, canReset, onReset }: {
  speakers: string[];
  slots: ReadonlyMap<string, number>;
  onRename: (from: string, to: string) => void;
  canReset?: boolean;
  onReset?: () => void;
}) {
  // A speaker's colour slot stays the same through renames, so it identifies the chip.
  const [editing, setEditing] = useState<string | number | null>(null);
  const root = useRef<HTMLDivElement>(null);

  if (!speakers.length) return null;

  return (
    <div className="spk" ref={root}>
      <span className="lbl">Speakers:</span>
      {speakers.map((name, index) => {
        const id = slots.get(name) ?? name;
        const color = speakerClass(slots.get(name));
        return editing === id ? (
          <span key={id} className={`who ${color} is-editing`}>
            <span className="dot" aria-hidden="true" />
            <input
              autoFocus
              defaultValue={name}
              aria-label="Speaker name"
              onFocus={(e) => e.target.select()}
              onBlur={(e) => {
                const value = e.target.value.trim();
                setEditing(null);
                if (value && value !== name) onRename(name, value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
                e.preventDefault();
                const field = e.currentTarget;
                const value = field.value.trim();
                field.value = name;   // blur then sees no change
                flushSync(() => field.blur());
                // Before saving, so the merge question gives the focus back to this chip.
                root.current?.querySelectorAll<HTMLElement>("button.who")[index]?.focus();
                if (e.key === "Enter" && value && value !== name) onRename(name, value);
              }}
            />
          </span>
        ) : (
          <button key={id} type="button" className={`who ${color}`} title="Click to rename"
                  onClick={() => setEditing(id)}>
            <span className="dot" aria-hidden="true" />{name}
          </button>
        );
      })}
      <span className="spk-hint">Click a name to rename it everywhere</span>
      {canReset && <button type="button" className="btn ghost sm" onClick={onReset}>Reset speakers</button>}
    </div>
  );
}
