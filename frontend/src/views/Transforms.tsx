import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api";
import { CheckIcon } from "../icons";
import { LocalModelSettings } from "../components/LocalModelSettings";
import { Modal } from "../components/ui/Modal";
import { Button } from "../components/ui/Button";
import { TransformEditor } from "../components/TransformEditor";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities, Transform } from "../types";

interface Props {
  preferences: DictationPreferences | null;
  capabilities: DictationCapabilities | null;
  preferencesError: string;
  capabilitiesError: string;
  onRetryPreferences: () => Promise<void>;
  onRetryCapabilities: () => Promise<void>;
  onPreferencesChanged: (preferences: DictationPreferences) => void;
  onCapabilitiesChanged: (capabilities: DictationCapabilities | null) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Rewrites could not be updated.";
}

export function Transforms({
  preferences, capabilities, preferencesError, capabilitiesError, onRetryPreferences,
  onRetryCapabilities, onPreferencesChanged, onCapabilitiesChanged,
}: Props) {
  const [items, setItems] = useState<Transform[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Transform | null>(null);
  const [replacementId, setReplacementId] = useState("minimal-cleanup");
  const [deleteError, setDeleteError] = useState("");
  const dirtyRef = useRef(false);

  const selected = useMemo(() => items.find((item) => item.id === selectedId) ?? null,
    [items, selectedId]);
  const handleDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  useEffect(() => {
    let current = true;
    api.listTransforms().then((transformList) => {
      if (!current) return;
      setItems(transformList.transforms);
      setSelectedId(transformList.selected_transform_id);
      setLoading(false);
    }).catch((reason: unknown) => {
      if (!current) return;
      setError(errorMessage(reason));
      setLoading(false);
    });
    return () => { current = false; };
  }, []);

  async function choose(transform: Transform) {
    if (transform.id === selectedId || pending) return;
    if (dirtyRef.current && !window.confirm("Discard your unsaved rewrite edits?")) return;
    setPending(true);
    setError("");
    try {
      const result = await api.selectTransform(transform.id);
      setSelectedId(result.selected_transform_id);
      setCreating(false);
      dirtyRef.current = false;
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  function beginCreate() {
    if (dirtyRef.current && !window.confirm("Discard your unsaved rewrite edits?")) return;
    setCreating(true);
    dirtyRef.current = true;
    setError("");
  }

  async function saveTransform(name: string, prompt: string): Promise<Transform> {
    setError("");
    const current = creating ? null : selected;
    if (!current && !creating) throw new Error("Choose a rewrite to edit.");
    const result = current
      ? await api.updateTransform(current.id, name, prompt)
      : await api.addTransform(name, prompt);
    if (!current) {
      setSelectedId(result.id);
      setCreating(false);
    }
    setItems((current) => {
      const exists = current.some((item) => item.id === result.id);
      return exists
        ? current.map((item) => item.id === result.id ? result : item)
        : [...current, result];
    });
    dirtyRef.current = false;
    return result;
  }

  async function confirmDelete() {
    if (!deleting) return;
    setPending(true);
    setDeleteError("");
    try {
      const replacingCurrent = deleting.id === selectedId;
      await api.deleteTransform(deleting.id, replacingCurrent ? replacementId : undefined);
      setItems((current) => current.filter((item) => item.id !== deleting.id));
      if (replacingCurrent) setSelectedId(replacementId);
      setDeleting(null);
      dirtyRef.current = false;
    } catch (reason) {
      setDeleteError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  const replacementOptions = items.filter((item) => item.id !== deleting?.id);

  return (
    <div className="list-page">
      <div className="list-head">
        <div>
          <h1>Rewrites</h1>
          <p className="list-lede">Save instructions for editing dictated or selected text.</p>
        </div>
        <button type="button" className="list-btn" onClick={beginCreate} disabled={loading || pending}>
          New rewrite
        </button>
      </div>

      {error && <p className="list-caption is-error" role="alert">{error}</p>}
      {loading ? (
        <div className="list-group list-loading" role="status" aria-label="Loading your local rewrites">
          <span /><span /><span />
        </div>
      ) : (
        <>
          <div className="list-group" role="group" aria-label="Available rewrites">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className="list-row"
                aria-pressed={selectedId === item.id}
                disabled={pending}
                onClick={() => void choose(item)}
              >
                <span className="list-grow">
                  <span className="list-title">{item.name}</span>
                  <span className="list-sub">{item.is_builtin ? "Built in" : "Custom"}</span>
                </span>
                {selectedId === item.id && <CheckIcon size={16} className="list-check" />}
              </button>
            ))}
            {items.length === 0 && <div className="list-empty">No saved rewrites yet.</div>}
          </div>

          {(creating || selected) && (
            <TransformEditor
              key={creating ? "new-transform" : selected?.id}
              transform={creating ? null : selected}
              onSave={saveTransform}
              onReset={() => api.resetTransform(selected!.id)}
              onCommitted={(item) => {
                setItems((current) => current.map((entry) => entry.id === item.id ? item : entry));
                dirtyRef.current = false;
              }}
              onCancelCreate={() => { setCreating(false); dirtyRef.current = false; }}
              onDelete={() => {
                if (!selected) return;
                setDeleting(selected);
                setDeleteError("");
                setReplacementId(items.find((item) => item.id !== selected.id)?.id ?? "");
              }}
              onDirtyChange={handleDirtyChange}
            />
          )}

          {preferences ? (
            <LocalModelSettings
              preferences={preferences}
              capabilities={capabilities}
              capabilitiesError={capabilitiesError}
              onRetryCapabilities={onRetryCapabilities}
              onPreferencesChanged={onPreferencesChanged}
              onCapabilitiesChanged={onCapabilitiesChanged}
            />
          ) : (
            <section className="transform-model-card" aria-labelledby="transform-model-heading">
              <div className="transform-model-card__head">
                <div><p className="transform-eyebrow">LOCAL INFERENCE</p><h2 id="transform-model-heading">Speech and cleanup models</h2></div>
              </div>
              <p className="transform-inline-warning" role="alert">{preferencesError || "Dictation settings are unavailable."}</p>
              <Button variant="secondary" onClick={onRetryPreferences}>Retry settings</Button>
            </section>
          )}
        </>
      )}

      <Modal
        open={deleting !== null}
        size="compact"
        title={`Delete ${deleting?.name ?? "rewrite"}`}
        onClose={() => { setDeleting(null); setDeleteError(""); }}
      >
        <div className="transform-delete-dialog">
          {deleting?.id === selectedId ? (
            <>
              <p>This rewrite is active. Choose what to use before it is removed.</p>
              <label htmlFor="transform-replacement">Replace with</label>
              <select id="transform-replacement" value={replacementId}
                      onChange={(event) => setReplacementId(event.target.value)}>
                {replacementOptions.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </>
          ) : (
            <p>Delete this custom rewrite from this device?</p>
          )}
          {deleteError && <p className="list-caption is-error" role="alert">{deleteError}</p>}
          <div className="transform-editor-actions__primary">
            <Button variant="ghost" onClick={() => setDeleting(null)} disabled={pending}>Cancel</Button>
            <Button variant="outline" className="danger" onClick={() => void confirmDelete()}
                    disabled={pending || (deleting?.id === selectedId && !replacementId)}>
              {pending ? "Deleting…" : "Delete transform"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
