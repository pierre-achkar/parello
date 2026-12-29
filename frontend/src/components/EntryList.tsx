/** Vocabulary and Inserts: one searchable list, edited in place, with undo for deletes. */
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { SearchIcon, TrashIcon } from "../icons";
import { deleteWithUndo, flushDelete, ignoreRepeat, toast, useHiddenIds } from "./ui/Toast";

export interface Entry { id: string; key: string; value: string }

/** Every visible text and limit that differs between the two screens. */
export interface EntryCopy {
  title: string;
  lede: string;
  addButton: string;
  note?: ReactNode;
  cardLabel: string;
  searchLabel: string;
  keyLabel: string;
  valueLabel: string;
  valueMax?: number;
  count(total: number): string;
  emptyText: string;
  duplicate(key: string): string;
  rowTitle(key: string): string;
  /** The line under the row's title, or "" for none. */
  rowSub(value: string): string;
  /** Why this value cannot be saved, or "". */
  check?(value: string): string;
}

export interface EntryListProps {
  kind: "term" | "insert";
  entries: Entry[];
  copy: EntryCopy;
  onAdd(key: string, value: string): Promise<unknown>;
  onUpdate(id: string, key: string, value: string): Promise<unknown>;
  onDelete(id: string): Promise<unknown>;
  onChanged(): void;
}

/** The open row: a new entry (id null) or one being edited. */
interface Form { session: number; id: string | null; key: string; value: string; error: string; busy: boolean }

function fold(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/ß/g, "ss")
    .replace(/ς/g, "σ");
}

export function EntryList({ kind, entries, copy, onAdd, onUpdate, onDelete, onChanged }: EntryListProps) {
  const [query, setQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<"a-z" | "z-a">("a-z");
  const [form, setForm] = useState<Form | null>(null);
  /** Folded key of the row to highlight. */
  const [fresh, setFresh] = useState("");
  /** Row whose Edit button gets the keyboard back. */
  const [returnTo, setReturnTo] = useState("");
  const sessions = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const insert = kind === "insert";

  const hidden = useHiddenIds();
  const isHidden = (entry: Entry) => hidden.has(`${kind}:${entry.id}`);
  const visible = entries.filter((entry) => !isHidden(entry));
  const needle = fold(query.trim());
  const matches = (key: string, value: string) => fold(key).includes(needle) || fold(value).includes(needle);
  const rows = visible
    .filter((entry) => matches(entry.key, entry.value))
    .sort((left, right) => fold(left.key).localeCompare(fold(right.key), "en-US") * (sortOrder === "a-z" ? 1 : -1));

  const taken = (key: string, except: string | null) =>
    visible.some((entry) => entry.id !== except && fold(entry.key) === fold(key.trim()));
  const duplicate = form !== null && form.key.trim() !== "" && taken(form.key, form.id);
  const cantSave = !form || form.busy || duplicate || !form.key.trim() || !form.value.trim();

  const open = (entry?: Entry) => setForm({
    session: ++sessions.current, id: entry?.id ?? null, key: entry?.key ?? "", value: entry?.value ?? "",
    error: "", busy: false,
  });
  /** Change the open row, unless another one has been opened in the meantime. */
  const patch = (session: number, next: Partial<Form>) =>
    setForm((current) => current?.session === session ? { ...current, ...next } : current);

  /** Close the open row and give the keyboard back. `shown` is false if the search now hides that row. */
  function close(shown = true) {
    if (!form) return;
    setForm(null);
    if (form.id === null || !shown) addButton.current?.focus(); else setReturnTo(form.id);
  }

  async function save() {
    if (!form || cantSave) return;
    const { session, id } = form;
    const key = form.key.trim();
    const value = insert ? form.value : form.value.trim();
    const problem = copy.check?.(value);
    if (problem) { patch(session, { error: problem }); return; }
    patch(session, { busy: true, error: "" });
    try {
      // The backend may still hold a word that was just deleted and would refuse it.
      if (id === null || entries.some((entry) => isHidden(entry) && fold(entry.key) === fold(key))) await flushDelete();
      if (id === null) await onAdd(key, value); else await onUpdate(id, key, value);
    } catch (reason) {
      patch(session, { busy: false, error: reason instanceof Error ? reason.message : "It could not be saved." });
      return;
    }
    onChanged();
    toast(id === null ? `Added “${key}”` : "Saved");
    if (id === null) setQuery("");
    setFresh(fold(key));
    if (session === sessions.current) close(matches(key, value));
  }

  function remove(entry: Entry, button: HTMLButtonElement) {
    // The next row's delete button, else the previous one's, else the add button.
    const buttons = [...button.closest("ul")!.querySelectorAll<HTMLButtonElement>("[data-delete]")];
    const at = buttons.indexOf(button);
    (buttons[at + 1] ?? buttons[at - 1] ?? addButton.current)?.focus();
    setFresh(fold(entry.key)); // so the row lights up if it is brought back
    deleteWithUndo(`${kind}:${entry.id}`, entry.key, () => onDelete(entry.id).then(onChanged));
  }

  /** On the fields and the buttons of the open row. */
  function onEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    if (!form?.busy) close();
  }

  /** On the fields only, so that Enter on a button presses that button. */
  function onEnter(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return; // an accent or IME choice is not a save
    if (event.key === "Enter" && !(insert && event.shiftKey)) {
      event.preventDefault();
      void save();
    }
  }

  function composer(current: Form, saveLabel: string) {
    const error = duplicate ? copy.duplicate(current.key.trim()) : current.error;
    const set = (field: "key" | "value", text: string) => patch(current.session, { [field]: text, error: "" });
    return (
      <>
        <div className="list-grow tool-fields" onKeyDown={onEscape}>
          <input className={`ed-input${duplicate ? " is-invalid" : ""}`} aria-invalid={duplicate}
                 aria-label={copy.keyLabel} placeholder={copy.keyLabel} type="text" maxLength={80} autoFocus
                 value={current.key} onChange={(event) => set("key", event.target.value)} onKeyDown={onEnter} />
          {insert ? (
            <textarea className="ed-textarea" aria-label={copy.valueLabel} placeholder={copy.valueLabel} rows={2}
                      value={current.value} onChange={(event) => set("value", event.target.value)} onKeyDown={onEnter} />
          ) : (
            <input className="ed-input" aria-label={copy.valueLabel} placeholder={copy.valueLabel} type="text"
                   maxLength={copy.valueMax} value={current.value}
                   onChange={(event) => set("value", event.target.value)} onKeyDown={onEnter} />
          )}
          {error && (
            <div className="field-msg tool-fields__err" role="alert">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                   strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5" /><path d="M12 16.5v.01" />
              </svg>
              <span>{error}</span>
            </div>
          )}
        </div>
        <div className="tool-row-acts" onKeyDown={onEscape}>
          <button className="list-btn" onClick={() => close()} disabled={current.busy} type="button">Cancel</button>
          <button className="list-btn is-primary" disabled={cantSave} onClick={() => void save()} type="button">
            {saveLabel}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className="list-page">
      <div className="list-head">
        <div>
          <h1>{copy.title}</h1>
          <p className="list-lede">{copy.lede}</p>
        </div>
        <button ref={addButton} className="list-btn is-primary" type="button" onClick={() => open()}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          {copy.addButton}
        </button>
      </div>
      {copy.note}
      <section className="tool-card" aria-label={copy.cardLabel}>
        {visible.length > 0 && (
          <div className="tool-bar">
            <label className="list-search">
              <SearchIcon />
              <input aria-label={copy.searchLabel} placeholder={copy.searchLabel} type="search" value={query}
                     autoCorrect="off" autoCapitalize="off" spellCheck={false}
                     onChange={(event) => { setQuery(event.target.value); setReturnTo(""); }} />
            </label>
            <span className="tool-count">{copy.count(visible.length)}</span>
            <label className="list-sort">
              <span className="list-sr-only">Sort by</span>
              <select aria-label="Sort by" value={sortOrder}
                      onChange={(event) => setSortOrder(event.target.value as "a-z" | "z-a")}>
                <option value="a-z">A–Z</option>
                <option value="z-a">Z–A</option>
              </select>
            </label>
          </div>
        )}
        <ul className="list-group tool-rows">
          {form && form.id === null && <li className="list-row is-composer">{composer(form, "Add")}</li>}
          {rows.map((entry) => (
            <li key={entry.id} className={`list-row${form?.id === entry.id ? " is-editing" : ""}${fresh === fold(entry.key) ? " is-new-row" : ""}`}>
              {form?.id === entry.id ? composer(form, "Save") : (
                <>
                  <div className="list-grow">
                    <div className="list-title">{copy.rowTitle(entry.key)}</div>
                    {copy.rowSub(entry.value) && <div className="list-sub" style={{ whiteSpace: "pre-wrap" }}>{copy.rowSub(entry.value)}</div>}
                  </div>
                  <button aria-label={`Edit ${entry.key}`} className="list-btn is-plain" type="button"
                          autoFocus={returnTo === entry.id} onBlur={() => setReturnTo("")}
                          onClick={() => open(entry)}>Edit</button>
                  <button aria-label={`Delete ${entry.key}`} className="list-btn is-icon" type="button" data-delete onKeyDown={ignoreRepeat}
                          onClick={(event) => remove(entry, event.currentTarget)}><TrashIcon /></button>
                </>
              )}
            </li>
          ))}
        </ul>
        {rows.length === 0 && (
          <p className="list-empty">{visible.length ? `Nothing matches “${query.trim()}”.` : copy.emptyText}</p>
        )}
      </section>
    </div>
  );
}
