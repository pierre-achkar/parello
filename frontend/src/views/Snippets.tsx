/** Personal exact-utterance snippets with verbatim local expansion. */

import { useMemo, useState, type FormEvent } from "react";

import { api } from "../api";
import { SearchIcon, TrashIcon } from "../icons";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import type { Snippet } from "../types";

interface Props {
  entries: Snippet[];
  onChanged: () => void;
}

type SortOrder = "a-z" | "z-a";
const MAX_BODY = 16_000;

function fold(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/ß/g, "ss")
    .replace(/ς/g, "σ");
}

function characterCount(value: string): number {
  return Array.from(value).length;
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : "The snippet could not be updated.";
}

function preview(body: string): string {
  const characters = Array.from(body);
  return characters.length > 180 ? `${characters.slice(0, 180).join("")}…` : body;
}

export function Snippets({ entries, onChanged }: Props) {
  const [query, setQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("a-z");
  const [newTrigger, setNewTrigger] = useState("");
  const [newBody, setNewBody] = useState("");
  const [addError, setAddError] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Snippet | null>(null);
  const [trigger, setTrigger] = useState("");
  const [body, setBody] = useState("");
  const [formError, setFormError] = useState("");
  const [invalidField, setInvalidField] = useState<"trigger" | "body" | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<Snippet | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [pendingId, setPendingId] = useState("");

  const normalizedQuery = fold(query.trim());
  const filtered = useMemo(() => {
    const matching = entries.filter((entry) => !normalizedQuery
      || fold(entry.trigger).includes(normalizedQuery)
      || fold(entry.body).includes(normalizedQuery));
    return matching.sort((left, right) => {
      const compared = fold(left.trigger).localeCompare(fold(right.trigger), "en-US");
      return sortOrder === "a-z" ? compared : -compared;
    });
  }, [entries, normalizedQuery, sortOrder]);

  function resetEditor() {
    setEditing(null);
    setTrigger("");
    setBody("");
    setFormError("");
    setInvalidField(null);
    setSaving(false);
  }

  function openEdit(entry: Snippet) {
    setEditing(entry);
    setTrigger(entry.trigger);
    setBody(entry.body);
    setFormError("");
    setInvalidField(null);
  }

  /** Returns a problem message and the field it belongs to, or null when the snippet can be saved. */
  function validate(nextTrigger: string, nextBody: string): { message: string; field: "trigger" | "body" } | null {
    if (!nextTrigger.trim()) return { message: "Enter a trigger phrase to save the snippet.", field: "trigger" };
    if (characterCount(nextBody) > MAX_BODY) {
      return { message: "Text to insert must be 16,000 characters or fewer.", field: "body" };
    }
    return null;
  }

  async function addSnippet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = validate(newTrigger, newBody);
    setAddError(problem?.message ?? "");
    if (problem) return;
    setAdding(true);
    try {
      await api.addSnippet(newTrigger, newBody);
      setNewTrigger("");
      setNewBody("");
      onChanged();
    } catch (error) {
      setAddError(messageFrom(error));
    } finally {
      setAdding(false);
    }
  }

  async function saveSnippet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const problem = validate(trigger, body);
    if (problem) {
      setFormError(problem.message);
      setInvalidField(problem.field);
      return;
    }

    setFormError("");
    setInvalidField(null);
    setSaving(true);
    try {
      await api.updateSnippet(editing.id, trigger, body);
      resetEditor();
      onChanged();
    } catch (error) {
      const message = messageFrom(error);
      setFormError(message);
      setInvalidField(message.toLowerCase().includes("trigger") ? "trigger" : null);
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setPendingId(deleting.id);
    setDeleteError("");
    try {
      await api.removeSnippet(deleting.id);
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
      <h1>Inserts</h1>
      <p className="list-lede">Say a phrase on its own to insert your saved text.</p>

      <form className="list-add" onSubmit={(event) => void addSnippet(event)} noValidate>
        <input type="text" aria-label="Say this" placeholder="Say this" value={newTrigger}
               aria-invalid={Boolean(addError)} aria-describedby={addError ? "snippet-add-error" : undefined}
               onChange={(event) => { setNewTrigger(event.target.value); setAddError(""); }} />
        <input type="text" aria-label="Text to insert" placeholder="Text to insert" value={newBody}
               onChange={(event) => setNewBody(event.target.value)} />
        <button type="submit" className="list-btn is-primary" disabled={!newTrigger.trim() || adding}>
          {adding ? "Adding…" : "Add"}
        </button>
      </form>
      {addError && <p id="snippet-add-error" className="list-caption is-error" role="alert">{addError}</p>}
      <p className="list-caption">
        <strong>Exact match only.</strong> Case, repeated spaces, and punctuation at the edges are ignored.
        Longer sentences, partial matches, and chains do not expand.
      </p>

      <div className="list-tools">
        <label className="list-search">
          <SearchIcon />
          <input type="search" aria-label="Search inserts" placeholder="Search phrases and text to insert"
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

      <ul className="list-group" aria-label="Saved inserts">
        {filtered.length === 0 ? (
          <li className="list-empty">
            {entries.length > 0 || normalizedQuery ? (
              <p>No matches for ‘{query.trim()}’.</p>
            ) : (
              <>
                <div className="list-title">No inserts yet</div>
                Add a phrase you say often, and the text to insert, above.
              </>
            )}
          </li>
        ) : filtered.map((entry) => (
          <li className="list-row" key={entry.id}>
            <div className="list-grow">
              <div className="list-title">“{entry.trigger}”</div>
              <div className="list-sub" style={{ whiteSpace: "pre-wrap" }}>{preview(entry.body) || "Empty text to insert"}</div>
            </div>
            <button type="button" className="list-btn is-plain" disabled={pendingId === entry.id}
                    aria-label={`Edit ${entry.trigger}`} onClick={() => openEdit(entry)}>Edit</button>
            <button type="button" className="list-btn is-icon" disabled={pendingId === entry.id}
                    aria-label={`Delete ${entry.trigger}`} onClick={() => {
                      setDeleting(entry);
                      setDeleteError("");
                    }}>
              <TrashIcon />
            </button>
          </li>
        ))}
      </ul>

      <Modal open={editing !== null} size="compact"
             title="Edit insert" onClose={resetEditor}>
        <form className="list-editor" onSubmit={(event) => void saveSnippet(event)} noValidate>
          <p>
            Only an exact spoken phrase expands. Longer sentences and partial matches stay unchanged;
            the saved text bypasses cleanup and is inserted verbatim.
          </p>
          <div>
            <label htmlFor="snippet-trigger">Say this</label>
            <input
              id="snippet-trigger"
              data-autofocus
              type="text"
              value={trigger}
              onChange={(event) => setTrigger(event.target.value)}
              aria-invalid={invalidField === "trigger"}
              aria-describedby={invalidField === "trigger" ? "snippet-form-error" : "snippet-trigger-help"}
            />
            <p id="snippet-trigger-help" className="list-caption">
              Matching ignores case, repeated spaces, and punctuation at the phrase edges.
            </p>
          </div>
          <div>
            <label htmlFor="snippet-body">Text to insert</label>
            <textarea
              id="snippet-body"
              rows={12}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              aria-invalid={invalidField === "body"}
              aria-describedby={invalidField === "body"
                ? "snippet-form-error" : "snippet-body-count"}
            />
            <p id="snippet-body-count" className="list-caption" aria-live="polite">
              {characterCount(body).toLocaleString()} / {MAX_BODY.toLocaleString()} characters
            </p>
          </div>
          {formError && <p id="snippet-form-error" className="list-caption is-error" role="alert">{formError}</p>}
          <div className="list-editor-actions">
            <Button variant="ghost" onClick={resetEditor} disabled={saving}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={deleting !== null} size="compact" title="Delete insert"
             onClose={() => { setDeleting(null); setDeleteError(""); }}>
        <div className="list-editor">
          <p>Delete <strong>{deleting?.trigger}</strong>? This removes it from this device.</p>
          {deleteError && <p className="list-caption is-error" role="alert">{deleteError}</p>}
          <div className="list-editor-actions">
            <Button variant="ghost" onClick={() => { setDeleting(null); setDeleteError(""); }}
                    disabled={pendingId === deleting?.id}>Cancel</Button>
            <Button variant="outline" className="danger" onClick={() => void confirmDelete()}
                    disabled={pendingId === deleting?.id}>
              {pendingId === deleting?.id ? "Deleting…" : "Delete"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
