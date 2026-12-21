/** One message at the bottom of the window, and deletes that can be undone for 5 seconds. */
import { useSyncExternalStore } from "react";
import { CheckIcon } from "../../icons";

interface Pending { id: string; commit: () => Promise<unknown>; timer: number }
interface State { text: string; error: boolean; pending: Pending | null; hidden: ReadonlySet<string> }

let state: State = { text: "", error: false, pending: null, hidden: new Set() };
let hideTimer = 0;
/** Why a delete failed, held back while a newer one can still be undone. */
let failure = "";
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
function set(next: Partial<State>) { state = { ...state, ...next }; listeners.forEach((fn) => fn()); }
const without = (id: string) => new Set([...state.hidden].filter((other) => other !== id));

export function toast(text: string, error = false) {
  settle();
  if (failure) { [text, error, failure] = [failure, true, ""]; }
  window.clearTimeout(hideTimer);
  set({ text, error });
  hideTimer = window.setTimeout(() => set({ text: "" }), error ? 6000 : 2200);
}

/** Run a waiting delete now. The row stays hidden; if the delete fails it comes back with the reason. */
function settle() {
  const { pending } = state;
  if (!pending) return;
  window.clearTimeout(pending.timer);
  set({ pending: null, text: "" });
  pending.commit().catch((reason: unknown) => {
    set({ hidden: without(pending.id) });
    const why = reason instanceof Error ? reason.message : "It could not be deleted.";
    // toast() would settle a newer delete, taking its Undo away.
    if (state.pending) failure = why; else toast(why, true);
  });
}

/** Say why an earlier delete failed, now that nothing is waiting. */
const report = () => { if (failure) toast(failure, true); };
const expire = () => { settle(); report(); };

/** Hide the row at once and delete it after 5 seconds unless Undo is pressed. `id` must be unique across lists. */
export function deleteWithUndo(id: string, name: string, commit: () => Promise<unknown>) {
  settle();
  window.clearTimeout(hideTimer);
  const short = name.length > 38 ? `${name.slice(0, 36)}…` : name;
  set({ text: `Deleted “${short}”`, error: false, hidden: new Set([...state.hidden, id]),
    pending: { id, commit, timer: window.setTimeout(expire, 5000) } });
}

function undo() {
  const { pending } = state;
  if (!pending) return;
  window.clearTimeout(pending.timer);
  set({ pending: null, text: "", hidden: without(pending.id) });
  report();
}

/** Ids that are deleted or about to be; lists leave them out. */
export const useHiddenIds = () => useSyncExternalStore(subscribe, () => state.hidden);

window.addEventListener("pagehide", settle);

export function Toasts() {
  const { text, error, pending } = useSyncExternalStore(subscribe, () => state);
  return (
    <div role={error ? "alert" : "status"}>
      {text && (
        <div className="ok-toast">
          {!pending && !error && <span className="ok-toast__ico"><CheckIcon size={14} /></span>}
          <span>{text}</span>
          {pending && <button className="fb-btn" type="button" onClick={undo}>Undo</button>}
        </div>
      )}
    </div>
  );
}
