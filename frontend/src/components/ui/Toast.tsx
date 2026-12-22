/** One message at the bottom of the window, and deletes that can be undone for 5 seconds. */
import { useSyncExternalStore } from "react";
import { CheckIcon } from "../../icons";

interface Pending { id: string; commit: () => Promise<unknown>; timer: number }
interface State { text: string; error: boolean; pending: Pending | null; hidden: ReadonlySet<string> }

let state: State = { text: "", error: false, pending: null, hidden: new Set() };
let hideTimer = 0;
/** Why a delete failed, held back while a newer one can still be undone. */
let failure = "";
/** Deletes that have been sent and have not finished. */
const sending = new Set<Promise<unknown>>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
function set(next: Partial<State>) { state = { ...state, ...next }; listeners.forEach((fn) => fn()); }
const without = (id: string) => new Set([...state.hidden].filter((other) => other !== id));

export function toast(text: string, error = false) {
  settle();
  // A new error is shown as it is; a held one waits for the next chance.
  if (failure && !error) { [text, error, failure] = [failure, true, ""]; }
  window.clearTimeout(hideTimer);
  set({ text, error });
  hideTimer = window.setTimeout(() => { set({ text: "" }); reportIfIdle(); }, error ? 6000 : 2200);
}

/** Run a waiting delete now. The row stays hidden; if the delete fails it comes back with the reason. */
function settle() {
  const { pending } = state;
  if (!pending) return;
  window.clearTimeout(pending.timer);
  set({ pending: null, text: "" });
  const run = pending.commit();
  sending.add(run);
  run.catch((reason: unknown) => {
    set({ hidden: without(pending.id) });
    const why = reason instanceof Error ? reason.message : "It could not be deleted.";
    // toast() would settle a newer delete, taking its Undo away.
    if (state.pending) failure = failure ? `${failure} ${why}` : why; else toast(why, true);
  }).finally(() => sending.delete(run));
}

/** Send a waiting delete now and wait until every sent one has finished. Rejects if one fails. */
export function flushDelete() {
  settle();
  return Promise.all(sending).finally(reportIfIdle);
}

/** Say why an earlier delete failed, now that nothing is waiting. */
const report = () => {
  if (!failure) return;
  const why = failure;
  failure = "";
  toast(why, true);
};
const expire = () => { settle(); report(); };
/** Show a held failure by itself once nothing is waiting and no message is up. */
function reportIfIdle() { if (!state.pending && !state.text) report(); }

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

/** True while a delete can still be undone; a new message would end that. */
export const deletePending = () => state.pending !== null;

/** For delete buttons: a held Enter must not go on to the row that takes the focus. */
export const ignoreRepeat = (event: { repeat: boolean; preventDefault(): void }) => {
  if (event.repeat) event.preventDefault();
};

/** Ids that are deleted or about to be; lists leave them out. */
export const useHiddenIds = () => useSyncExternalStore(subscribe, () => state.hidden);

window.addEventListener("pagehide", settle);
/** The Mac app calls this before it stops the backend, and quits once every sent delete has been answered. */
Object.assign(window, { parelloBeforeQuit: () => { settle(); return Promise.allSettled(sending); } });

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
