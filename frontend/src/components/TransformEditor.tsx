import { useEffect, useState, type FormEvent } from "react";

import { Button } from "./ui/Button";
import type { Transform } from "../types";

const MAX_NAME = 80;
const MAX_PROMPT = 2_000;

function count(value: string): number {
  return Array.from(value).length;
}

interface Props {
  transform: Transform | null;
  onSave: (name: string, prompt: string) => Promise<Transform>;
  onReset: () => Promise<Transform>;
  onCommitted: (transform: Transform) => void;
  onCancelCreate: () => void;
  onDelete: () => void;
  onDirtyChange: (dirty: boolean) => void;
}

export function TransformEditor({
  transform, onSave, onReset, onCommitted, onCancelCreate, onDelete, onDirtyChange,
}: Props) {
  const [name, setName] = useState(transform?.name ?? "");
  const [prompt, setPrompt] = useState(transform?.prompt ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const locked = transform?.is_builtin === true;
  const dirty = !transform || name !== transform.name || prompt !== transform.prompt;

  useEffect(() => {
    setName(transform?.name ?? "");
    setPrompt(transform?.prompt ?? "");
    setError("");
    setSaved(false);
  }, [transform?.id]);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSaved(false);
    if (!name.trim()) {
      setError("Enter a name for this rewrite.");
      return;
    }
    if (count(name.trim()) > MAX_NAME) {
      setError(`Rewrite names must be ${MAX_NAME} characters or fewer.`);
      return;
    }
    if (!prompt.trim()) {
      setError("Prompt cannot be empty.");
      return;
    }
    if (count(prompt) > MAX_PROMPT) {
      setError(`Prompts must be ${MAX_PROMPT.toLocaleString()} characters or fewer.`);
      return;
    }

    setSaving(true);
    try {
      const updated = await onSave(name.trim(), prompt);
      onCommitted(updated);
      setName(updated.name);
      setPrompt(updated.prompt);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "This rewrite could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  // Built-ins are read-only now, but a prompt edited before that change stays stored;
  // restoring the default is the only way back.
  async function restore() {
    setError("");
    setSaved(false);
    setSaving(true);
    try {
      const restored = await onReset();
      onCommitted(restored);
      setName(restored.name);
      setPrompt(restored.prompt);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "This rewrite could not be restored.");
    } finally {
      setSaving(false);
    }
  }

  function cancel() {
    setError("");
    setSaved(false);
    if (!transform) {
      onCancelCreate();
      return;
    }
    setName(transform.name);
    setPrompt(transform.prompt);
  }

  return (
    <section aria-label={transform ? `Edit ${transform.name}` : "Create rewrite"}>
      <form onSubmit={(event) => void submit(event)} noValidate>
        {!locked && (
          <>
            <h2 className="list-heading"><label htmlFor="transform-name">Name</label></h2>
            <input
              id="transform-name"
              type="text"
              value={name}
              onChange={(event) => { setName(event.target.value); setSaved(false); }}
              aria-invalid={!!error && (!name.trim() || count(name.trim()) > MAX_NAME)}
              aria-describedby={error ? "transform-name-count transform-form-error" : "transform-name-count"}
            />
            <p id="transform-name-count" className="list-caption">{count(name)} / {MAX_NAME} characters</p>
          </>
        )}
        <h2 className="list-heading"><label htmlFor="transform-prompt">Instructions</label></h2>
        <textarea
          id="transform-prompt"
          rows={6}
          readOnly={locked}
          value={prompt}
          onChange={(event) => { setPrompt(event.target.value); setSaved(false); }}
          aria-invalid={!!error && (!prompt.trim() || count(prompt) > MAX_PROMPT)}
          aria-describedby={error
            ? "transform-prompt-help transform-prompt-count transform-form-error"
            : "transform-prompt-help transform-prompt-count"}
        />
        <div className="transform-prompt-footer">
          <p id="transform-prompt-help" className="list-caption">
            {locked
              ? "Built-in instructions can’t be edited. Create a new rewrite to write your own."
              : "Runs on your local model. Replacing selected text always asks for review first."}
          </p>
          {!locked && (
            <p id="transform-prompt-count" className="list-caption" aria-live="polite">
              {count(prompt).toLocaleString()} / {MAX_PROMPT.toLocaleString()}
            </p>
          )}
        </div>
        {dirty && !locked && <p className="list-caption" role="status">Unsaved changes</p>}

        {error && <p id="transform-form-error" className="list-caption is-error" role="alert">{error}</p>}
        {saved && !error && <p className="list-caption" role="status">Saved on this device.</p>}

        {locked && (
          <div className="transform-editor-actions">
            <Button variant="ghost" onClick={() => void restore()} disabled={saving}>
              {saving ? "Restoring…" : "Restore Default"}
            </Button>
          </div>
        )}
        {!locked && (
          <div className="transform-editor-actions">
            <div className="transform-editor-actions__secondary">
              {transform && (
                <Button variant="ghost" className="danger" onClick={onDelete} disabled={saving}>
                  Delete transform
                </Button>
              )}
            </div>
            <div className="transform-editor-actions__primary">
              <Button variant="ghost" onClick={cancel} disabled={saving}>Cancel</Button>
              <Button variant="primary" type="submit" disabled={saving || !dirty}>
                {saving ? "Saving…" : transform ? "Save changes" : "Create rewrite"}
              </Button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}
