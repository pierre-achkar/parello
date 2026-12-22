import { fmtDur } from "../../format";

/** Play button and time. `audio` is false once the recording's audio is gone; then nothing is shown. */
export function MiniPlayer({ audio, duration, playhead, playing, onToggle, hint }: {
  audio: boolean;
  duration: number;
  playhead: number;
  playing: boolean;
  onToggle: () => void;
  hint?: string;
}) {
  if (!audio) return null;
  return (
    <div className="mini-player">
      <button className="mini-play" type="button" aria-label={playing ? "Pause" : "Play"} onClick={onToggle}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          {playing
            ? <><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></>
            : <path d="M8 5v14l11-7z" />}
        </svg>
      </button>
      <span className="mini-time">{fmtDur(playhead)} / {fmtDur(duration)}</span>
      <span className="mini-hint">{hint}</span>
    </div>
  );
}
