import { useEffect, useState } from "react";

import { fmtDur } from "../format";
import { elapsedSeconds, type LiveState } from "../hooks/useLiveSession";

interface Props {
  live: LiveState;
  onReturn: () => void;
}

export function LiveReturn({ live, onReturn }: Props) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  const elapsed = elapsedSeconds(live, now);
  const paused = live.pausedAt !== null;

  return (
    <button className={`live-return${paused ? " is-paused" : ""}`} type="button" onClick={onReturn}>
      <span aria-hidden="true" />{paused ? "Paused" : "Recording"} {fmtDur(elapsed) || "0:00"}
      <span className="live-return__separator">·</span> Return
    </button>
  );
}
