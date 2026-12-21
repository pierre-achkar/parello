/** Personal exact-utterance snippets with verbatim local expansion. */

import { api } from "../api";
import { EntryList, type EntryCopy } from "../components/EntryList";
import type { Snippet } from "../types";

interface Props {
  entries: Snippet[];
  onChanged: () => void;
}

const MAX_BODY = 16_000;

function preview(body: string): string {
  const characters = Array.from(body);
  return characters.length > 180 ? `${characters.slice(0, 180).join("")}…` : body;
}

const COPY: EntryCopy = {
  title: "Inserts",
  lede: "Say a phrase on its own to insert your saved text.",
  addButton: "New insert",
  note: (
    <div className="tool-note">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
           strokeWidth="2" strokeLinecap="round">
        <circle cx="12" cy="12" r="9" /><path d="M12 11v5.5" /><path d="M12 7.5v.01" />
      </svg>
      <p>
        <strong>Exact match only.</strong>{" "}
        Say the phrase on its own. Case, extra spaces and punctuation at the edges don’t matter; longer sentences and partial matches don’t expand.
      </p>
    </div>
  ),
  cardLabel: "Saved inserts",
  searchLabel: "Search phrases and text to insert",
  keyLabel: "Say this",
  valueLabel: "Text to insert",
  count: (total) => `${total} ${total === 1 ? "insert" : "inserts"}`,
  emptyText: "Nothing here yet. Use “New insert” to add your first insert.",
  duplicate: (key) => `You already have an insert for “${key}”.`,
  rowTitle: (key) => `“${key}”`,
  rowSub: preview,
  check: (body) => Array.from(body).length > MAX_BODY ? "Text to insert must be 16,000 characters or fewer." : "",
};

export function Snippets({ entries, onChanged }: Props) {
  return (
    <EntryList
      kind="insert"
      copy={COPY}
      entries={entries.map((entry) => ({ id: entry.id, key: entry.trigger, value: entry.body }))}
      onAdd={(trigger, body) => api.addSnippet(trigger, body)}
      onUpdate={(id, trigger, body) => api.updateSnippet(id, trigger, body)}
      onDelete={(id) => api.removeSnippet(id)}
      onChanged={onChanged}
    />
  );
}
