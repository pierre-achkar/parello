import { useEffect, useState } from "react";

import { speakerClass } from "./SpeakerChips";
import { useMenu } from "./useMenu";

/** The speaker name on a transcript line, as a button that opens a menu of
 *  the speakers plus a new one. Clicks stop here so picking a speaker never
 *  also seeks the line. */
export function LineSpeaker({ speaker, speakers, slots, onPick }: {
  speaker: string;
  speakers: string[];
  slots: ReadonlyMap<string, number>;
  onPick: (name: string) => void;
}) {
  const { open, toggle, close, trigger, root } = useMenu();
  const [naming, setNaming] = useState(false);
  useEffect(() => { if (!open) setNaming(false); }, [open]);
  const pick = (name: string) => { close(); if (name && name !== speaker) onPick(name); };
  return (
    <span className="line-speaker" {...root} onClick={(event) => event.stopPropagation()}>
      <button ref={trigger} type="button" className="who" aria-label="Change speaker for this line"
              aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        {speaker}
      </button>
      {open && (
        <>
          <span className="rt-scrim" onClick={close} />
          <span role="menu" aria-label="Who said this?" className="who-menu">
            <span className="who-menu__t">Who said this?</span>
            {speakers.map((name) => (
              <button key={name} type="button" role="menuitemradio" aria-checked={name === speaker}
                      className={`who-opt ${speakerClass(slots.get(name))}`} onClick={() => pick(name)}>
                <i />{name}
              </button>
            ))}
            {naming ? (
              <input className="ed-input" autoFocus aria-label="Name for the new speaker" placeholder="Name"
                     onKeyDown={(event) => {
                       if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                       event.preventDefault();
                       pick(event.currentTarget.value.trim());
                     }} />
            ) : (
              <button type="button" role="menuitem" className="who-opt" onClick={() => setNaming(true)}>New speaker…</button>
            )}
          </span>
        </>
      )}
    </span>
  );
}
