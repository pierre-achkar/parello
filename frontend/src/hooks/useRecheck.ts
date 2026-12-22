import { useEffect, useRef } from "react";

export const RECHECK_MS = 5000;

/** While a problem is on screen, look again every few seconds and whenever the user comes
 *  back to Parello, so that the message goes away by itself once the problem is fixed. */
export function useRecheck(active: boolean, check: () => Promise<unknown>) {
  const latest = useRef(check);
  latest.current = check;
  useEffect(() => {
    if (!active) return;
    let looking = false;
    const look = () => {
      if (looking || document.visibilityState === "hidden") return;
      looking = true;
      latest.current().catch(() => {}).finally(() => { looking = false; });
    };
    const timer = window.setInterval(look, RECHECK_MS);
    window.addEventListener("focus", look);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", look); };
  }, [active]);
}
