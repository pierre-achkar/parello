import { useEffect, useState } from "react";

import { fmtDur } from "../format";

interface Props {
  startedAt: number;
  onReturn: () => void;
}

export function LiveReturn({ startedAt, onReturn }: Props) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  const elapsed = startedAt ? Math.floor((now - startedAt) / 1000) : 0;

  return (
    <button className="live-return" type="button" onClick={onReturn}>
      <span aria-hidden="true" />Recording {fmtDur(elapsed) || "0:00"}
      <span className="live-return__separator">·</span> Return
    </button>
  );
}
