/** Personal vocabulary and exact local dictation replacements. */

import { api } from "../api";
import { EntryList, type EntryCopy } from "../components/EntryList";
import type { DictionaryEntry } from "../types";

interface Props {
  entries: DictionaryEntry[];
  onChanged: () => void;
}

const COPY: EntryCopy = {
  title: "Vocabulary",
  lede: "Fix words that dictation gets wrong.",
  addButton: "New term",
  cardLabel: "Vocabulary terms",
  searchLabel: "Search your vocabulary",
  keyLabel: "Parello writes",
  valueLabel: "Change to",
  valueMax: 120,
  count: (total) => `${total} ${total === 1 ? "term" : "terms"}`,
  emptyText: "Nothing here yet. Use “New term” to add your first term.",
  duplicate: (key) => `“${key}” is already in your vocabulary.`,
  rowTitle: (key) => key,
  // A term saved before both fields were needed has no replacement, so it changes nothing.
  rowSub: (value) => value ? `Replaced with “${value}”` : "No effect yet. Add what to change it to.",
};

export function Dictionary({ entries, onChanged }: Props) {
  return (
    <EntryList
      kind="term"
      copy={COPY}
      entries={entries.map((entry) => ({ id: entry.id, key: entry.term, value: entry.expansion ?? "" }))}
      onAdd={(term, expansion) => api.addDictionaryEntry(term, expansion || null)}
      // Pins are no longer shown; the stored value is passed through unchanged.
      onUpdate={(id, term, expansion) => api.updateDictionaryEntry(
        id, term, expansion || null, entries.find((entry) => entry.id === id)?.starred ?? false)}
      onDelete={(id) => api.removeDictionaryEntry(id)}
      onChanged={onChanged}
    />
  );
}
