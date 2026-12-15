/** Personal vocabulary and exact local dictation replacements. */

import { useMemo, useState, type FormEvent } from "react";

import { api } from "../api";
import { SearchIcon, TrashIcon } from "../icons";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import type { DictionaryEntry } from "../types";

interface Props {
  entries: DictionaryEntry[];
  onChanged: () => void;
}

type SortOrder = "a-z" | "z-a";

function fold(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/ß/g, "ss")
    .replace(/ς/g, "σ");
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "The dictionary could not be updated.";
}

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" width="17" height="17"
         fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5"
         strokeLinejoin="round">
      <path d="m10 2.5 2.25 4.56 5.03.73-3.64 3.55.86 5.01L10 14l-4.5 2.36.86-5.01-3.64-3.55 5.03-.73L10 2.5z" />
    </svg>
  );
}

export function Dictionary({ entries, onChanged }: Props) {
  const [query, setQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("a-z");
  const [newTerm, setNewTerm] = useState("");
  const [newExpansion, setNewExpansion] = useState("");
  const [addError, setAddError] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<DictionaryEntry | null>(null);
  const [term, setTerm] = useState("");
  const [expansion, setExpansion] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<DictionaryEntry | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [pendingId, setPendingId] = useState("");
  const [pageError, setPageError] = useState("");

  const normalizedQuery = fold(query.trim());
  const filtered = useMemo(() => {
    const matching = entries.filter((entry) => {
      if (!normalizedQuery) return true;
      return fold(entry.term).includes(normalizedQuery)
        || fold(entry.expansion || "").includes(normalizedQuery);
    });
    return matching.sort((left, right) => {
      if (left.starred !== right.starred) return left.starred ? -1 : 1;
      const compared = fold(left.term).localeCompare(fold(right.term), "en-US");
      return sortOrder === "a-z" ? compared : -compared;
    });
  }, [entries, normalizedQuery, sortOrder]);

  function resetEditor() {
    setEditing(null);
    setTerm("");
    setExpansion("");
    setFormError("");
    setSaving(false);
  }

  function openEdit(entry: DictionaryEntry) {
    setEditing(entry);
    setTerm(entry.term);
    setExpansion(entry.expansion || "");
    setFormError("");
  }

  /** Returns an error message, or "" when the term can be saved. */
  function validate(rawTerm: string, ignoreId?: string): string {
    const cleanTerm = rawTerm.trim();
    if (!cleanTerm) return "Enter a term to save it.";
    const duplicate = entries.some((entry) => entry.id !== ignoreId && fold(entry.term) === fold(cleanTerm));
    const existingNameIsUnchanged = editing && fold(editing.term) === fold(cleanTerm);
    return duplicate && !existingNameIsUnchanged ? "A term with this name already exists." : "";
  }

  async function addEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = validate(newTerm);
    setAddError(problem);
    if (problem) return;
    setAdding(true);
    try {
      await api.addDictionaryEntry(newTerm.trim(), newExpansion.trim() || null);
      setNewTerm("");
      setNewExpansion("");
      onChanged();
    } catch (error) {
      setAddError(messageFrom(error));
    } finally {
      setAdding(false);
    }
  }

  async function saveEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const problem = validate(term, editing.id);
    if (problem) {
      setFormError(problem);
      return;
    }
    setFormError("");
    setSaving(true);
    try {
      await api.updateDictionaryEntry(editing.id, term.trim(), expansion.trim() || null, editing.starred);
      resetEditor();
      onChanged();
    } catch (error) {
      setFormError(messageFrom(error));
      setSaving(false);
    }
  }

  async function toggleStar(entry: DictionaryEntry) {
    setPageError("");
    setPendingId(entry.id);
    try {
      await api.updateDictionaryEntry(entry.id, entry.term, entry.expansion, !entry.starred);
      onChanged();
    } catch (error) {
      setPageError(messageFrom(error));
    } finally {
      setPendingId("");
    }
  }

  function askToDelete(entry: DictionaryEntry) {
    setDeleting(entry);
    setDeleteError("");
  }

  async function confirmDelete() {
    if (!deleting) return;
    setPendingId(deleting.id);
    setDeleteError("");
    try {
      await api.removeDictionaryEntry(deleting.id);
      setDeleting(null);
      onChanged();
    } catch (error) {
      setDeleteError(messageFrom(error));
    } finally {
      setPendingId("");
    }
  }

  return (
    <div className="list-page">
      <h1>Vocabulary</h1>
      <p className="list-lede">Teach Parello how to spell names and terms.</p>

      <form className="list-add" onSubmit={(event) => void addEntry(event)} noValidate>
        <input type="text" aria-label="Term" placeholder="Term" maxLength={80}
               value={newTerm} aria-invalid={Boolean(addError)}
               aria-describedby={addError ? "dictionary-add-error" : undefined}
               onChange={(event) => { setNewTerm(event.target.value); setAddError(""); }} />
        <input type="text" aria-label="Replace with (optional)" placeholder="Replace with (optional)" maxLength={120}
               value={newExpansion} onChange={(event) => setNewExpansion(event.target.value)} />
        <button type="submit" className="list-btn is-primary" disabled={!newTerm.trim() || adding}>
          {adding ? "Adding…" : "Add"}
        </button>
      </form>
      {addError && <p id="dictionary-add-error" className="list-caption is-error" role="alert">{addError}</p>}

      <div className="list-tools">
        <label className="list-search">
          <SearchIcon />
          <input type="search" aria-label="Search vocabulary" placeholder="Search your vocabulary"
                 value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <label className="list-sort">
          <span>Sort by</span>
          <select aria-label="Sort by" value={sortOrder}
                  onChange={(event) => setSortOrder(event.target.value as SortOrder)}>
            <option value="a-z">A–Z</option>
            <option value="z-a">Z–A</option>
          </select>
        </label>
      </div>

      {pageError && <p className="list-caption is-error" role="alert">{pageError}</p>}

      <ul className="list-group" aria-label="Vocabulary terms">
        {filtered.length === 0 ? (
          <li className="list-empty">
            {entries.length > 0 || normalizedQuery ? (
              <p>No matches for ‘{query.trim()}’.</p>
            ) : (
              <>
                <div className="list-title">No terms yet</div>
                Add names and terms above. They stay on this Mac.
              </>
            )}
          </li>
        ) : filtered.map((entry) => (
          <li className="list-row" key={entry.id}>
            <button
              type="button"
              className="list-btn is-icon"
              aria-label={`${entry.starred ? "Unpin" : "Pin"} ${entry.term}`}
              aria-pressed={entry.starred}
              disabled={pendingId === entry.id}
              onClick={() => void toggleStar(entry)}
            >
              <StarIcon filled={entry.starred} />
            </button>
            <div className="list-grow">
              <div className="list-title">{entry.term}</div>
              {entry.expansion && <div className="list-sub">Replaced with “{entry.expansion}”</div>}
            </div>
            <button type="button" className="list-btn is-plain" disabled={pendingId === entry.id}
                    aria-label={`Edit ${entry.term}`} onClick={() => openEdit(entry)}>Edit</button>
            <button type="button" className="list-btn is-icon" disabled={pendingId === entry.id}
                    aria-label={`Delete ${entry.term}`} onClick={() => askToDelete(entry)}>
              <TrashIcon />
            </button>
          </li>
        ))}
      </ul>

      <Modal open={editing !== null} size="compact"
             title="Edit term"
             onClose={resetEditor}>
        <form className="list-editor" onSubmit={(event) => void saveEntry(event)} noValidate>
          <p>Replacements are applied on this Mac after dictation.</p>
          <label htmlFor="dictionary-term">
            Term
            <input
              id="dictionary-term"
              data-autofocus
              type="text"
              maxLength={80}
              value={term}
              onChange={(event) => setTerm(event.target.value)}
              aria-invalid={Boolean(formError)}
              aria-describedby={formError ? "dictionary-form-error" : undefined}
            />
          </label>
          <label htmlFor="dictionary-expansion">
            Replace with (optional)
            <input
              id="dictionary-expansion"
              type="text"
              maxLength={120}
              value={expansion}
              onChange={(event) => setExpansion(event.target.value)}
            />
          </label>
          {formError && <p id="dictionary-form-error" className="list-caption is-error" role="alert">{formError}</p>}
          <div className="list-editor-actions">
            <Button variant="ghost" onClick={resetEditor} disabled={saving}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={deleting !== null} size="compact" title="Delete term"
             onClose={() => { setDeleting(null); setDeleteError(""); }}>
        <div className="list-editor">
          <p>Delete <strong>{deleting?.term}</strong>? This removes it from this device’s vocabulary.</p>
          {deleteError && <p className="list-caption is-error" role="alert">{deleteError}</p>}
          <div className="list-editor-actions">
            <Button variant="ghost" onClick={() => { setDeleting(null); setDeleteError(""); }}
                    disabled={pendingId === deleting?.id}>Cancel</Button>
            <Button variant="outline" className="danger" onClick={() => void confirmDelete()}
                    disabled={pendingId === deleting?.id}>{pendingId === deleting?.id ? "Deleting…" : "Delete"}</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
