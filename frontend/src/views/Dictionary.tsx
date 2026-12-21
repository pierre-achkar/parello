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
  lede: "Teach Parello how to spell names and terms.",
  addButton: "Add term",
  cardLabel: "Vocabulary terms",
  searchLabel: "Search your vocabulary",
  keyLabel: "Term",
  valueLabel: "Replace with (optional)",
  valueMax: 120,
  count: (total) => `${total} ${total === 1 ? "term" : "terms"}`,
  emptyText: "Nothing here yet. Use “Add term” to add your first term.",
  duplicate: (key) => `“${key}” is already in your vocabulary.`,
  rowTitle: (key) => key,
  rowSub: (value) => `Replaced with “${value}”`,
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
