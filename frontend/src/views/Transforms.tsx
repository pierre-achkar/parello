import { useEffect, useRef, useState, type FormEvent, type MutableRefObject } from "react";
import { flushSync } from "react-dom";

import { api } from "../api";
import { Alert } from "../components/ui/Alert";
import { ConfirmModal } from "../components/ui/ConfirmModal";
import { Switch } from "../components/ui/Switch";
import { toast } from "../components/ui/Toast";
import { useRecheck } from "../hooks/useRecheck";
import type { DictationPreferences } from "../dictation/types";
import type { DictationCapabilities, Transform } from "../types";

const MAX_NAME = 80;
const MAX_PROMPT = 2_000;
const FALLBACK_ID = "minimal-cleanup";
const CURRENT_ROW = '.rw-list [aria-pressed="true"]';
const NAME = ".rw-detail__name";

interface Props {
  /** While this screen is open, whatever closes it asks here first. */
  leaveGuard?: MutableRefObject<((action: () => void) => void) | null>;
  preferences: DictationPreferences | null;
  capabilities: DictationCapabilities | null;
  preferencesError: string;
  capabilitiesError: string;
  onRetryPreferences: () => Promise<void>;
  onRetryCapabilities: () => Promise<void>;
  onPreferencesChanged: (preferences: DictationPreferences) => void;
  onOpenModels: () => void;
}

type Draft = Pick<Transform, "name" | "prompt">;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Rewrites could not be updated.";
}

export function Transforms({
  leaveGuard, preferences, capabilities, preferencesError, capabilitiesError, onRetryPreferences,
  onRetryCapabilities, onPreferencesChanged, onOpenModels,
}: Props) {
  const [items, setItems] = useState<Transform[]>([]);
  /** The row shown on the right; null is a new rewrite that is not stored yet. */
  const [viewedId, setViewedId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fresh, setFresh] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discarding, setDiscarding] = useState<(() => void) | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [savingAuto, setSavingAuto] = useState(false);
  const [autoError, setAutoError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  /** Selector of the control that takes the keyboard after the next render. */
  const focus = useRef("");
  // What the server has in use, and the last row asked for; both outlive the render a request started in.
  const inUse = useRef("");
  const wanted = useRef("");
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    if (!focus.current || busy) return;
    root.current?.querySelector<HTMLElement>(focus.current)?.focus();
    focus.current = "";
  });

  /** One request at a time, in click order, so the last click is what stays in use. */
  function inOrder<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.current.then(task);
    queue.current = run.catch(() => {});
    return run;
  }

  function markInUse(id: string) {
    inUse.current = id;
    setActiveId(id);
  }

  useEffect(() => {
    let current = true;
    api.listTransforms().then(({ transforms, selected_transform_id }) => {
      if (!current) return;
      const id = transforms.some((item) => item.id === selected_transform_id) ? selected_transform_id : FALLBACK_ID;
      setItems(transforms);
      setViewedId(id);
      markInUse(id);
      setLoading(false);
    }).catch((reason: unknown) => {
      if (!current) return;
      setError(errorMessage(reason));
      setLoading(false);
    });
    return () => { current = false; };
  }, []);

  const viewed = items.find((item) => item.id === viewedId) ?? null;
  const form: Draft | null = draft ?? viewed;
  const builtin = viewed?.is_builtin === true;
  const dirty = draft !== null && (viewed
    ? draft.name !== viewed.name || draft.prompt !== viewed.prompt
    : draft.name !== "" || draft.prompt !== "");
  const promptLength = Array.from(form?.prompt ?? "").length;

  function unlessDirty(action: () => void) {
    if (dirty) setDiscarding(() => action);
    else action();
  }

  /** What had the keyboard last in the editor. */
  const field = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!leaveGuard) return;
    leaveGuard.current = unlessDirty;
    return () => { leaveGuard.current = null; };
  });

  /** Back to the open editor. The Mac web view does not focus a clicked button, so the dialog may have no way back. */
  function keepEditing() {
    flushSync(() => setDiscarding(null));
    if (document.activeElement === document.body) field.current?.focus();
  }

  function view(id: string | null) {
    setViewedId(id);
    setDraft(id === null ? { name: "", prompt: "" } : null);
    setError("");
  }

  function select(id: string) {
    view(id);
    wanted.current = id;
    inOrder(() => api.selectTransform(id))
      .then((result) => markInUse(result.selected_transform_id))
      .catch((reason: unknown) => { if (wanted.current === id) setError(errorMessage(reason)); });
  }

  /** A save, copy or restore: rows wait, and a failure leaves what was typed. */
  async function change(request: () => Promise<Transform>, button: string, next: string) {
    setBusy(true);
    setError("");
    try {
      const result = await inOrder(request);
      const added = !items.some((item) => item.id === result.id);
      setItems((current) => added ? [...current, result] : current.map((item) => item.id === result.id ? result : item));
      // The backend puts a new rewrite in use as it stores it.
      if (added) markInUse(result.id);
      setViewedId(result.id);
      setDraft(null);
      setFresh(result.id);
      focus.current = next;
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      focus.current = button;
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || !dirty) return;
    const name = draft.name.trim();
    if (Array.from(name).length > MAX_NAME) {
      setError(`Rewrite names must be ${MAX_NAME} characters or fewer.`);
    } else if (promptLength > MAX_PROMPT) {
      setError(`Prompts must be ${MAX_PROMPT.toLocaleString("en-US")} characters or fewer.`);
    } else if (await change(() => viewed
      ? api.updateTransform(viewed.id, name, draft.prompt)
      : api.addTransform(name, draft.prompt), "#rewrite-save", CURRENT_ROW)) {
      toast("Rewrite saved");
    }
  }

  async function remove() {
    if (!viewed) return;
    const { id } = viewed;
    setBusy(true);
    setDeleteError("");
    try {
      await inOrder(async () => {
        // The backend wants a replacement for the rewrite in use, and only then.
        const replacing = inUse.current === id;
        await api.deleteTransform(id, replacing ? FALLBACK_ID : undefined);
        if (replacing) markInUse(FALLBACK_ID);
      });
      setItems((current) => current.filter((item) => item.id !== id));
      view(inUse.current);
      setDeleting(false);
      focus.current = CURRENT_ROW;
      toast("Rewrite deleted");
    } catch (reason) {
      setDeleteError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function saveAuto(on: boolean) {
    setSavingAuto(true);
    setAutoError("");
    try {
      onPreferencesChanged(await api.updateDictationPreferences({ cleanup_mode: on ? "minimal" : "off" }));
      toast(on ? "Selected rewrite applies to every dictation" : "Rewrites are now applied only when you ask");
      void onRetryCapabilities();
    } catch (reason) {
      setAutoError(errorMessage(reason));
    } finally {
      setSavingAuto(false);
    }
  }

  const cleanup = capabilities?.cleanup;
  const offline = cleanup?.runtime === "unreachable";
  useRecheck(cleanup?.status === "unavailable", onRetryCapabilities);

  return (
    <div className="list-page" ref={root}>
      <div className="list-head">
        <div>
          <h1>Rewrites</h1>
          <p className="list-lede">Save instructions for editing dictated or selected text.</p>
        </div>
        <button className="list-btn is-primary" type="button" disabled={loading || busy}
                onClick={() => {
                  if (viewedId === null && draft) root.current?.querySelector<HTMLElement>(NAME)?.focus();
                  else unlessDirty(() => { view(null); focus.current = NAME; });
                }}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          New rewrite
        </button>
      </div>

      {preferences ? (
        <div className="tool-setting">
          <div className="list-grow">
            <strong>Apply to every dictation</strong>
            {preferences.cleanup_enabled && cleanup?.model_status === "missing"
              ? <p className="is-warn">Rewrites need the local AI model. Until it is downloaded, dictation is inserted exactly as recognized.</p>
              : <p>{preferences.cleanup_enabled
                ? "Each dictation is cleaned with the rewrite marked “In use”."
                : "To use a rewrite, select text in any app, right-click the Flow Bar and choose “Rewrite selection”."}</p>}
          </div>
          <Switch id="auto-apply-transform" label="Apply the rewrite in use to every dictation"
                  checked={preferences.cleanup_enabled} disabled={savingAuto}
                  onChange={(on) => void saveAuto(on)} />
        </div>
      ) : (
        <p className="list-caption is-error" role="alert">
          {preferencesError || "Dictation settings are unavailable."}{" "}
          <button className="list-btn is-plain" type="button" onClick={() => void onRetryPreferences()}>Try again</button>
        </p>
      )}
      {autoError && <p className="list-caption is-error" role="alert">{autoError}</p>}

      {error && <p className="list-caption is-error" role="alert">{error}</p>}
      {loading ? (
        <div className="list-group list-loading" role="status" aria-label="Loading your local rewrites">
          <span /><span /><span />
        </div>
      ) : (
        <div className="rw-split">
          <div className="tool-card rw-list">
            <div className="rw-list__head">Your rewrites</div>
            <div aria-label="Available rewrites" className="list-group" role="group">
              {items.map((item) => (
                <button key={item.id} type="button" className={`list-row${fresh === item.id ? " is-new-row" : ""}`}
                        aria-pressed={viewedId === item.id} disabled={busy}
                        // The open row is clicked again to retry, never to drop its edits.
                        onClick={() => { if (item.id !== viewedId) unlessDirty(() => select(item.id)); else if (!dirty) select(item.id); }}>
                  <span className="list-grow">
                    <span className="list-title">{item.name}</span>
                    <span className="list-sub">{item.is_builtin ? "Built in" : "Custom"}</span>
                  </span>
                  {activeId === item.id && (
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="rw-check"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                  )}
                </button>
              ))}
              {viewedId === null && draft && (
                <button type="button" className="list-row" aria-pressed="true">
                  <span className="list-grow">
                    <span className="list-title">{draft.name || "Untitled rewrite"}</span>
                    <span className="list-sub">Custom</span>
                  </span>
                </button>
              )}
            </div>
          </div>

          {form && (
            <section aria-label={`Edit ${viewed?.name ?? "new rewrite"}`} className="tool-card rw-detail"
                     onFocus={(event) => { field.current = event.target; }}>
              <form noValidate onSubmit={(event) => void save(event)}>
                <header className="rw-detail__head">
                  <div className="list-grow">
                    {builtin ? <h2 className="rw-detail__title">{form.name}</h2> : (
                      <input aria-label="Rewrite name" className="rw-detail__name" maxLength={MAX_NAME}
                             placeholder="Name this rewrite" value={form.name} readOnly={busy}
                             onChange={(event) => setDraft({ name: event.target.value, prompt: form.prompt })}
                             onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
                    )}
                    <p className="rw-detail__meta">
                      <span className="rw-dot" />
                      {builtin ? "Built in" : "Custom"}{viewed && activeId === viewed.id && (preferences?.cleanup_enabled === false ? " · Selected" : " · In use")}
                    </p>
                  </div>
                  <div className="rw-detail__acts">
                    {viewed && builtin ? (
                      <>
                        {viewed.edited && (
                          <button id="rewrite-restore" className="list-btn is-plain" type="button" disabled={busy}
                                  onClick={() => void change(() => api.resetTransform(viewed.id), "#rewrite-restore", "#rewrite-duplicate")}>
                            Restore Default
                          </button>
                        )}
                        <button id="rewrite-duplicate" className="list-btn" type="button" disabled={busy}
                                onClick={() => unlessDirty(() => void change(
                                  () => api.addTransform(`${viewed.name} (my version)`, viewed.prompt), "#rewrite-duplicate", NAME))}>
                          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>
                          Duplicate and edit
                        </button>
                      </>
                    ) : (
                      <>
                        {viewed && (
                          <button aria-label="Delete rewrite" title="Delete rewrite" className="list-btn is-icon" type="button"
                                  disabled={busy} onClick={() => { setDeleteError(""); setDeleting(true); }}>
                            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></svg>
                          </button>
                        )}
                        {dirty && (
                          <button className="list-btn" type="button" disabled={busy}
                                  onClick={() => { view(viewedId); focus.current = NAME; }}>Discard</button>
                        )}
                        <button id="rewrite-save" className="list-btn is-primary" type="submit"
                                disabled={busy || !dirty || !form.name.trim() || !form.prompt.trim()}>Save</button>
                      </>
                    )}
                  </div>
                </header>
                <div className="rw-detail__body">
                  <label className="rw-label" htmlFor="transform-prompt">Instructions</label>
                  <textarea id="transform-prompt" rows={7} aria-describedby="transform-prompt-help"
                            placeholder="Describe how Parello should rewrite your text."
                            readOnly={builtin || busy} aria-invalid={promptLength > MAX_PROMPT} value={form.prompt}
                            onChange={(event) => setDraft({ name: form.name, prompt: event.target.value })} />
                  <div className="transform-prompt-footer">
                    <p className="list-caption" id="transform-prompt-help">
                      {builtin
                        ? "Built-in instructions can’t be edited. Duplicate this rewrite to make your own version."
                        : preferences?.cleanup_enabled === false
                          ? "Parello sends these instructions to your local model only when you ask for a rewrite."
                          : "Parello sends these instructions to your local model with each dictation."}
                    </p>
                    <p className="list-caption">{promptLength.toLocaleString("en-US")} / {MAX_PROMPT.toLocaleString("en-US")}</p>
                  </div>
                </div>
              </form>
            </section>
          )}
        </div>
      )}

      {cleanup?.status === "ready" ? (
        <div className="tool-status">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="5" width="14" height="14" rx="2.5" /><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" /></svg>
          <span>Local AI model <strong>{cleanup.model}</strong></span>
          <span className="tool-status__ok"><span className="rw-dot" />Ready</span>
          <span className="grow" />
          <button className="list-btn is-plain" type="button" onClick={onOpenModels}>Change in Settings</button>
        </div>
      ) : cleanup ? (
        <div className="rw-alert">
          {offline ? (
            <Alert tone="warn" title="Local AI isn’t running right now" actions={<>
              <button className="fb-btn" type="button" onClick={onOpenModels}>Open Models</button>
              <button className="fb-btn is-primary" type="button" onClick={() => void onRetryCapabilities()}>Test again</button>
            </>}>Rewrites pause until it is back.</Alert>
          ) : (
            <Alert tone="warn" title={cleanup.model_status === "missing" ? "Local AI model not downloaded" : "The local AI model can’t be used"}
                   actions={<button className="fb-btn is-primary" type="button" onClick={onOpenModels}>Open Models</button>}>
              {cleanup.model_status === "missing" ? "The local AI model isn’t downloaded yet, so rewrites can’t run."
                : `${cleanup.model}. ${cleanup.error || "It isn’t ready."}`}
            </Alert>
          )}
        </div>
      ) : capabilitiesError ? (
        <p className="list-caption is-error" role="alert">
          {capabilitiesError}{" "}
          <button className="list-btn is-plain" type="button" onClick={() => void onRetryCapabilities()}>Try again</button>
        </p>
      ) : (
        <p className="list-caption" role="status">Checking models…</p>
      )}

      <ConfirmModal open={discarding !== null} title="Discard your changes?" confirmLabel="Discard"
                    onCancel={keepEditing}
                    onConfirm={() => { discarding?.(); setDiscarding(null); }}>
        Your changes to this rewrite have not been saved.
      </ConfirmModal>
      <ConfirmModal open={deleting} title="Delete this rewrite?" confirmLabel="Delete" busy={busy} error={deleteError}
                    onCancel={() => { if (!busy) setDeleting(false); }} onConfirm={() => void remove()}>
        “{viewed?.name}” will be removed.
        <span className="sub">Dictations already cleaned with it stay as they are.</span>
      </ConfirmModal>
    </div>
  );
}
