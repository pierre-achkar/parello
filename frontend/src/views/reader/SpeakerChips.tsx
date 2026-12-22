import { useState } from "react";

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
  const [editing, setEditing] = useState<string | null>(null);

  if (!speakers.length) return null;

  return (
    <div className="spk">
      <span className="lbl">Speakers:</span>
      {speakers.map((name) =>
        editing === name ? (
          <input
            key={name}
            autoFocus
            defaultValue={name}
            aria-label={`Rename ${name}`}
            onFocus={(e) => e.target.select()}
            onBlur={(e) => {
              const value = e.target.value.trim();
              setEditing(null);
              if (value && value !== name) onRename(name, value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                e.currentTarget.value = name;   // blur then sees no change
                e.currentTarget.blur();
              }
            }}
          />
        ) : (
          <button key={name} className={`who ${speakerClass(slots.get(name))}`} title="Click to rename"
                  onClick={() => setEditing(name)}>
            <span className="dot" aria-hidden="true" />{name}
          </button>
        ),
      )}
      {canReset && <button type="button" className="btn ghost sm" onClick={onReset}>Reset speakers</button>}
    </div>
  );
}
