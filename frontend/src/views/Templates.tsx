/** Tools -> Templates: the one place brief templates are written. A template is a name and a prompt;
 *  its `##` headings are the sections of the brief. */

import { useEffect, useState, type FormEvent } from "react";

import { api } from "../api";
import { Button } from "../components/ui/Button";
import { Modal } from "../components/ui/Modal";
import type { BriefTemplate } from "../types";

const STARTER_PROMPT = "Write a concise brief using only what was said in the transcript.\n\n## Summary\nExplain what the meeting was about and what came out of it.\n\n## Next steps\nList agreed actions with owners and due dates when stated.";

interface Props {
  /** Set when the screen was opened from a meeting's Brief tab. */
  fromMeeting?: boolean;
  onBack?: () => void;
  /** A template created from a meeting is selected there, without generating. */
  onUse?: (id: string) => void;
}

const headings = (prompt: string) =>
  Array.from(prompt.matchAll(/^ {0,3}#{1,6}[ \t]+(\S.*)$/gm), (m) => m[1].trim());

export function Templates({ fromMeeting = false, onBack, onUse }: Props) {
  const [templates, setTemplates] = useState<BriefTemplate[]>([]);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState<BriefTemplate | "new" | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = () => api.listBriefTemplates()
    .then((r) => { setTemplates(r.templates); setLoadError(""); })
    .catch((err: Error) => setLoadError(err.message));
  useEffect(() => { void load(); }, []);

  const changed = () => { void load(); window.dispatchEvent(new Event("brief-templates-changed")); };
  const open = (template: BriefTemplate | "new") => {
    setEditing(template);
    setName(template === "new" ? "" : template.name);
    setPrompt(template === "new" ? STARTER_PROMPT : template.prompt);
    setError("");
  };
  const close = () => { setEditing(null); setRemoving(false); setError(""); };
  const template = editing === "new" ? null : editing;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !prompt.trim()) { setError("Enter a template name and a prompt."); return; }
    setSaving(true);
    try {
      if (template) await api.updateBriefTemplate(template.id, name, prompt);
      else {
        const created = await api.addBriefTemplate(name, prompt);
        if (fromMeeting && onUse) { changed(); onUse(created.id); return; }
      }
      close();
      changed();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!template) return;
    setSaving(true);
    try {
      await api.deleteBriefTemplate(template.id);
      close();
      changed();
    } catch (err) {
      setRemoving(false);
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const group = (title: string, items: BriefTemplate[], empty?: string) => (
    <>
      <h2 className="list-heading">{title}</h2>
      <ul className="list-group" aria-label={title}>
        {items.length === 0 && empty ? <li className="list-empty"><p>{empty}</p></li> : items.map((t) => (
          <li className="list-row" key={t.id}>
            <div className="list-grow">
              <div className="list-title">{t.name}</div>
              <div className="list-sub">{headings(t.prompt).join(" · ") || t.prompt.split("\n")[0]}</div>
            </div>
            <button type="button" className="list-btn is-plain" aria-label={`Edit ${t.name}`}
                    onClick={() => open(t)}>Edit</button>
          </li>
        ))}
      </ul>
    </>
  );

  return (
    <div className="list-page">
      {fromMeeting && <button type="button" className="list-btn is-plain" onClick={onBack}>‹ Back to Brief</button>}
      <div className="list-head">
        <div>
          <h1>Templates</h1>
          <p className="list-lede">Choose what goes into your meeting briefs.</p>
        </div>
        <button type="button" className="list-btn is-primary" onClick={() => open("new")}>New template</button>
      </div>
      {loadError && <p className="list-caption is-error" role="alert">{loadError}</p>}
      {group("Your templates", templates.filter((t) => !t.builtin), "No custom templates yet.")}
      {group("Built in", templates.filter((t) => t.builtin))}

      <Modal open={editing !== null} size="compact" title={template ? "Edit template" : "New template"} onClose={close}>
        <form className="list-editor" onSubmit={(event) => void save(event)} noValidate>
          <div>
            <label htmlFor="template-name">Template name</label>
            <input id="template-name" data-autofocus type="text" maxLength={60} value={name}
                   onChange={(e) => { setName(e.target.value); setError(""); }} />
          </div>
          <div>
            <label htmlFor="template-prompt">Prompt</label>
            <textarea id="template-prompt" rows={11} value={prompt} aria-describedby="template-prompt-help"
                      onChange={(e) => { setPrompt(e.target.value); setError(""); }} />
            <p id="template-prompt-help" className="list-caption">
              Describe the brief you want. Use ## for section headings.
            </p>
          </div>
          {error && <p className="list-caption is-error" role="alert">{error}</p>}
          {removing && (
            <p className="list-caption">
              “{template?.name}” will be removed. Briefs already generated with it will stay as they are.
            </p>
          )}
          <div className="list-editor-actions">
            {template?.builtin && (
              <Button variant="ghost" onClick={() => {
                setName(template.default_name ?? template.name);
                setPrompt(template.default_prompt ?? template.prompt);
                setError("");
              }}>Restore default</Button>
            )}
            {template && !template.builtin && (removing
              ? <Button variant="outline" className="danger" disabled={saving} onClick={() => void remove()}>Remove template</Button>
              : <Button variant="outline" className="danger" onClick={() => setRemoving(true)}>Remove</Button>)}
            <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={saving}>
              {!template && fromMeeting ? "Save and use" : "Save template"}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
