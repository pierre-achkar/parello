import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";

/** A menu under a button: arrow keys move, Esc closes. Spread `root` on the element around both. */
export function useMenu() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = () => [...(box.current?.querySelectorAll<HTMLElement>("[role^=menuitem]") ?? [])];

  useEffect(() => {
    if (open) (items().find((item) => item.getAttribute("aria-checked") === "true") ?? items()[0])?.focus();
  }, [open]);

  /** Gives the focus back to the button, unless it has moved to something outside the menu. */
  function close() {
    const focused = document.activeElement;
    const restore = !focused || focused === document.body || box.current?.contains(focused);
    flushSync(() => setOpen(false));
    if (restore) trigger.current?.focus();
  }

  const root = {
    ref: box,
    onBlur: (event: FocusEvent) => {
      if (open && event.relatedTarget && !box.current?.contains(event.relatedTarget)) setOpen(false);
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (!open || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.target instanceof HTMLInputElement) return;
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLElement);
      const next = { ArrowDown: (at + 1) % all.length, ArrowUp: (Math.max(at, 0) - 1 + all.length) % all.length,
        Home: 0, End: all.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      all[next]?.focus();
    },
  };
  return { open, toggle: () => (open ? close() : setOpen(true)), close, trigger, root };
}
