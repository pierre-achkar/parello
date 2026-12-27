import { useCallback, useEffect, useRef, useState } from "react";

import { useHiddenIds } from "../components/ui/Toast";
import { api } from "../api";
import type {
  DictationHistoryItem, DictationHistoryPage, DictationPreferences,
} from "../dictation/types";

const SEARCH_DELAY_MS = 300;
const FIRST_PAGE_SIZE = 25;
const NEXT_PAGE_SIZE = 10;
/** Deletes the server has confirmed: its total no longer counts them. */
const removed = new Set<string>();

export function useDictationHistory() {
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<DictationHistoryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [preferences, setPreferences] = useState<DictationPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [preferencesError, setPreferencesError] = useState<string | null>(null);
  const generation = useRef(0);
  const loadingMoreRef = useRef(false);
  const itemsRef = useRef<DictationHistoryItem[]>([]);
  /** The query whose answer is on screen. Reloading it keeps that answer, an empty list too, until the new one is there. */
  const shownQuery = useRef<string | null>(null);
  const [serverTotal, setServerTotal] = useState<number | null>(null);
  /** Counts local changes, so a refresh asked for before one cannot undo it. */
  const edits = useRef(0);
  const cursorRef = useRef<string | null>(null);
  const hidden = useHiddenIds();

  useEffect(() => { itemsRef.current = items; }, [items]);
  useEffect(() => { cursorRef.current = nextCursor; }, [nextCursor]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchInput.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let current = true;
    const activeGeneration = ++generation.current;
    const reloading = shownQuery.current === query;
    if (!reloading) {
      shownQuery.current = null;
      itemsRef.current = [];
      setLoading(true);
      setItems([]);
      setNextCursor(null);
    }
    setError(null);

    const editsBefore = edits.current;
    api.listDictationHistory({ query, limit: FIRST_PAGE_SIZE })
      .then((page: DictationHistoryPage) => {
        if (!current || generation.current !== activeGeneration) return;
        if (reloading && edits.current !== editsBefore) return;
        shownQuery.current = query;
        // ponytail: a refresh reads page one only (25 rows); rows loaded below it are not re-read until a new search or remount.
        const last = page.items.at(-1);
        const ids = new Set(page.items.map((item) => item.id));
        // Keep them only if the page still reaches them: else rows in between would never be listed.
        const older = reloading && page.next_cursor && last && itemsRef.current.some((item) => ids.has(item.id))
          ? itemsRef.current.filter((item) => !ids.has(item.id) && (item.created_at < last.created_at
            || (item.created_at === last.created_at && item.session_id < last.session_id)))
          : [];
        itemsRef.current = [...page.items, ...older];
        setItems(itemsRef.current);
        setNextCursor(older.length ? cursorRef.current : page.next_cursor);
        setServerTotal(page.total);
      })
      .catch((reason: Error) => {
        if (current && generation.current === activeGeneration) {
          setError(reason.message || "Dictation history could not be loaded.");
        }
      })
      .finally(() => {
        if (current && generation.current === activeGeneration) setLoading(false);
      });

    return () => { current = false; };
  }, [query, refreshVersion]);

  useEffect(() => {
    let current = true;
    api.getDictationPreferences()
      .then((value) => { if (current) setPreferences(value); })
      .catch((reason: Error) => {
        if (current) setPreferencesError(reason.message || "Dictation settings could not be loaded.");
      });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setRefreshVersion((value) => value + 1);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, []);

  const loadMore = useCallback(async () => {
    const cursor = nextCursor;
    const activeGeneration = generation.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await api.listDictationHistory({
        query,
        before: cursor,
        limit: NEXT_PAGE_SIZE,
      });
      // A refresh that answered first moved the list on: this page no longer follows its last row.
      if (generation.current !== activeGeneration || cursorRef.current !== cursor) return;
      setItems((current) => {
        const known = new Set(current.map((item) => item.id));
        const next = [...current, ...page.items.filter((item) => !known.has(item.id))];
        itemsRef.current = next;
        return next;
      });
      setNextCursor(page.next_cursor);
    } catch (reason) {
      if (generation.current === activeGeneration) {
        setError(reason instanceof Error ? reason.message : "More dictations could not be loaded.");
      }
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [nextCursor, query]);

  const change = useCallback((update: (current: DictationHistoryItem[]) => DictationHistoryItem[]) => {
    edits.current += 1;
    setItems((current) => {
      const next = update(current);
      itemsRef.current = next;
      return next;
    });
  }, []);

  const remove = useCallback(async (id: string) => {
    await api.deleteDictationHistory(id);
    removed.add(`dictation:${id}`);
    setServerTotal((count) => count === null ? null : count - 1);
    change((current) => current.filter((item) => item.id !== id));
  }, [change]);

  const replace = useCallback((updated: DictationHistoryItem) => {
    change((current) => current.map((item) => item.id === updated.id ? updated : item));
    return updated;
  }, [change]);
  const retryCleanup = useCallback((id: string) => api.retryDictationCleanup(id).then(replace), [replace]);
  const useOriginal = useCallback((id: string) => api.useOriginalDictation(id).then(replace), [replace]);
  const useCleaned = useCallback((id: string) => api.useCleanedDictation(id).then(replace), [replace]);

  const reload = useCallback(() => setRefreshVersion((current) => current + 1), []);

  return {
    searchInput,
    setSearchInput,
    query,
    items,
    nextCursor,
    preferences,
    preferencesError,
    loading,
    loadingMore,
    error,
    loadMore,
    remove,
    retryCleanup,
    useOriginal,
    useCleaned,
    total: serverTotal === null ? null : Math.max(0, serverTotal
      - [...hidden].filter((id) => id.startsWith("dictation:") && !removed.has(id)).length),
    reload,
  };
}
