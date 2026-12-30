/** Tools -> Templates: the one place brief templates are written. A template is a name and a prompt;
 *  its `##` headings are the sections of the brief. */

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { flushSync } from "react-dom";

import { api } from "../api";
import { ConfirmModal } from "../components/ui/ConfirmModal";
import { toast } from "../components/ui/Toast";
import { buildPrompt, parsePrompt } from "../templatePrompt";
import type { BriefTemplate } from "../types";

const MAX_NAME = 60;
const MAX_SECTIONS = 12;
/** The row of a new template that is not stored yet. */
const NEW = "";
const COPY_SUFFIX = " (my version)";

interface Props {
  /** While this screen is open, whatever closes it asks here first. */
  leaveGuard?: MutableRefObject<((action: () => void) => void) | null>;
  /** Set when the screen was opened from a meeting's Brief tab. */
  fromMeeting?: boolean;
  onBack?: () => void;
  /** A template saved from a meeting is selected there, without generating. */
  onUse?: (id: string) => void;
}

interface Section { id: number; title: string; instruction: string }
interface Draft { name: string; notes: string; sections: Section[] }

function toDraft(name: string, prompt: string): Draft {
  const { notes, sections } = parsePrompt(prompt);
  return { name, notes, sections: sections.map((section, id) => ({ ...section, id })) };
}

const newDraft = () => toDraft("", "## Summary\n\n## Decisions\n\n## Action items");
const isMine = (t: BriefTemplate) => !t.builtin || t.edited === true;
const titlesOf = (prompt: string) => parsePrompt(prompt).sections.map((s) => s.title);

/** A `#` line typed into the extra instructions must not turn into a section. Untouched notes stay as stored. */
function compose(draft: Draft, stored: Draft): string {
  const notes = draft.notes === stored.notes ? draft.notes : draft.notes.replace(/^[^\S\n]*(?:#+[^\S\n]*)+/gm, "");
  return buildPrompt({ notes, sections: draft.sections });
}

/** The backend matches a brief's lines to sections by trimmed, casefolded title. */
const titleKey = (title: string) => title.trim().toLowerCase().toUpperCase().toLowerCase();

/** The first two titled sections a brief could not tell apart, as indexes. */
function sameTitles(sections: Section[]): [number, number] | null {
  const seen = new Map<string, number>();
  for (const [i, section] of sections.entries()) {
    const key = titleKey(section.title);
    const first = seen.get(key);
    if (first !== undefined) return [first, i];
    if (key) seen.set(key, i);
  }
  return null;
}

export function Templates({ leaveGuard, fromMeeting = false, onBack, onUse }: Props) {
  const [templates, setTemplates] = useState<BriefTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  /** The row shown on the right; null until the list has loaded. */
  const [viewedId, setViewedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [fresh, setFresh] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [discarding, setDiscarding] = useState<(() => void) | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  /** Selector of the control that takes the keyboard after the next render. */
  const focus = useRef("");
  const nextSection = useRef(100);

  useEffect(() => {
    if (!focus.current || busy) return;
    root.current?.querySelector<HTMLElement>(focus.current)?.focus();
    focus.current = "";
  });

  /** After a retry, the button that was pressed is gone, so the keyboard is placed again. */
  function load(retry = false) {
    const settled = (next: string) => {
      setLoading(false);
      if (retry && document.activeElement === document.body) focus.current = next;
    };
    setLoading(true);
    setLoadError("");
    api.listBriefTemplates().then((r) => {
      setTemplates(r.templates);
      // A new template typed while the list was unavailable stays open.
      setViewedId((current) => current ?? (r.templates.find((t) => !isMine(t)) ?? r.templates[0])?.id ?? null);
      settled('.tp-list [aria-pressed="true"]');
    }).catch((reason: Error) => { setLoadError(reason.message); settled("#template-retry"); });
  }
  useEffect(() => load(), []);

  const viewed = templates.find((t) => t.id === viewedId) ?? null;
  const isNew = viewedId === NEW;
  const stored = viewed ? toDraft(viewed.name, viewed.prompt) : newDraft();
  const form = draft ?? (viewed ? stored : null);
  const readOnly = viewed !== null && !isMine(viewed);
  const dirty = draft !== null && (draft.name !== stored.name || compose(draft, stored) !== compose(stored, stored));
  const titled = form?.sections.filter((s) => s.title.trim()).length ?? 0;
  // A section without a title is left out of the prompt, so its hidden text would go with it.
  const untitled = form?.sections.findIndex((s) => !s.title.trim() && s.instruction) ?? -1;
  const twins = form && !readOnly ? sameTitles(form.sections) : null;
  const cantSave = busy || !dirty || untitled >= 0 || twins !== null || !form?.name.trim() || !(titled || form.notes.trim());
  const mine = templates.filter(isMine);
  const builtins = templates.filter((t) => !isMine(t));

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

  function view(id: string) {
    setViewedId(id);
    setDraft(id === NEW ? newDraft() : null);
    setError("");
  }

  function edit(change: Partial<Draft>) {
    if (!form) return;
    setDraft({ ...form, ...change });
    setError("");
  }

  const sectionControl = (id: number, control: string) => `[data-section="${id}"] ${control}`;

  function move(from: number, to: number) {
    const sections = [...form!.sections];
    const [section] = sections.splice(from, 1);
    sections.splice(to, 0, section);
    edit({ sections });
    // At an end the pressed direction is off, so the other one takes the keyboard.
    const up = to === 0 ? false : to === sections.length - 1 ? true : to < from;
    focus.current = sectionControl(section.id, `[aria-label="Move ${up ? "up" : "down"}"]`);
  }

  function removeSection(index: number) {
    const sections = form!.sections.filter((_, i) => i !== index);
    edit({ sections });
    const next = sections[index] ?? sections[index - 1];
    focus.current = next ? sectionControl(next.id, "input") : ".ed-add";
  }

  function addSection() {
    const id = nextSection.current++;
    edit({ sections: [...form!.sections, { id, title: "", instruction: "" }] });
    focus.current = sectionControl(id, "input");
  }

  function keep(template: BriefTemplate) {
    setTemplates((current) => current.some((t) => t.id === template.id)
      ? current.map((t) => t.id === template.id ? template : t) : [...current, template]);
    window.dispatchEvent(new Event("brief-templates-changed"));
  }

  /** A save or copy: rows wait, and a failure leaves what was typed. */
  async function change(request: () => Promise<BriefTemplate>, button: string, next: string, done: string) {
    setBusy(true);
    setError("");
    try {
      const result = await request();
      keep(result);
      setViewedId(result.id);
      setDraft(null);
      setFresh(result.id);
      focus.current = next;
      toast(done);
      return result;
    } catch (reason) {
      setError((reason as Error).message);
      focus.current = button;
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!form || cantSave) return;
    const name = form.name.trim();
    const prompt = compose(form, stored);
    const saved = await change(
      () => viewed ? api.updateBriefTemplate(viewed.id, name, prompt) : api.addBriefTemplate(name, prompt),
      "#template-save", '.tp-list [aria-pressed="true"]', "Template saved");
    if (saved && fromMeeting) onUse?.(saved.id);
  }

  const duplicate = (template: BriefTemplate) => void change(
    () => api.addBriefTemplate(template.name.slice(0, MAX_NAME - COPY_SUFFIX.length) + COPY_SUFFIX, template.prompt),
    "#template-duplicate", ".rw-detail__name", "Copied to your templates");

  /** An edited built-in is not removed: it goes back to its original. */
  async function remove() {
    if (!viewed) return;
    setBusy(true);
    setDeleteError("");
    try {
      if (viewed.builtin) {
        keep(await api.updateBriefTemplate(viewed.id, viewed.default_name!, viewed.default_prompt!));
        view(viewed.id);
      } else {
        await api.deleteBriefTemplate(viewed.id);
        setTemplates((current) => current.filter((t) => t.id !== viewed.id));
        window.dispatchEvent(new Event("brief-templates-changed"));
        const next = builtins[0] ?? mine.find((t) => t.id !== viewed.id);
        setViewedId(next?.id ?? null);
        setDraft(null);
        setError("");
      }
      setDeleting(false);
      focus.current = '.tp-list [aria-pressed="true"]';
      toast(viewed.builtin ? "Template restored" : "Template deleted");
    } catch (reason) {
      setDeleteError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const row = (t: BriefTemplate) => (
    <button key={t.id} type="button" className={`list-row${fresh === t.id ? " is-new-row" : ""}`}
            aria-pressed={viewedId === t.id} disabled={busy}
            onClick={() => { if (t.id !== viewedId) unlessDirty(() => view(t.id)); }}>
      <span className="list-grow">
        <span className="list-title">{t.name}</span>
        <span className="list-sub">{titlesOf(t.prompt).join(" · ") || "No sections yet"}</span>
      </span>
    </button>
  );

  return (
    <div className="list-page" ref={root}>
      {fromMeeting && (
        <button type="button" className="list-btn is-plain back-to-brief" disabled={busy}
                onClick={() => unlessDirty(() => onBack?.())}>‹ Back to Brief</button>
      )}
      <div className="list-head">
        <div>
          <h1>Templates</h1>
          <p className="list-lede">Choose what goes into your meeting briefs. You pick the template on the brief itself.</p>
        </div>
        <button className="list-btn is-primary" type="button" disabled={loading || busy}
                onClick={() => {
                  if (isNew) root.current?.querySelector<HTMLElement>(".rw-detail__name")?.focus();
                  else unlessDirty(() => { view(NEW); focus.current = ".rw-detail__name"; });
                }}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          New template
        </button>
      </div>

      {loadError && (
        <p className="list-caption is-error" role="alert">
          {loadError}{" "}
          <button id="template-retry" className="list-btn is-plain" type="button" onClick={() => load(true)}>Try again</button>
        </p>
      )}
      {error && <p className="list-caption is-error" role="alert">{error}</p>}
      {loading && !templates.length && !draft ? (
        <div className="list-group list-loading" role="status" aria-label="Loading your templates">
          <span /><span /><span />
        </div>
      ) : (
        <div className="rw-split tp-split">
          <div className="tool-card rw-list tp-list">
            <div className="rw-list__head">Your templates</div>
            {(mine.length > 0 || isNew) && (
              <div aria-label="Your templates" className="list-group" role="group">
                {mine.map(row)}
                {isNew && draft && (
                  <button type="button" className="list-row" aria-pressed="true">
                    <span className="list-grow">
                      <span className="list-title">{draft.name || "Untitled template"}</span>
                      <span className="list-sub">{draft.sections.map((s) => s.title.trim()).filter(Boolean).join(" · ") || "No sections yet"}</span>
                    </span>
                  </button>
                )}
              </div>
            )}
            {!loadError && mine.length === 0 && !isNew && (
              <p className="tp-empty">None yet. Duplicate a built-in one or start a new template.</p>
            )}
            <div className="rw-list__head tp-list__sep">Built in</div>
            <div aria-label="Built-in templates" className="list-group" role="group">{builtins.map(row)}</div>
          </div>

          {form && (
            <section aria-label={form.name || "New template"} className="tool-card rw-detail tp-detail"
                     onFocus={(e) => { field.current = e.target; }}>
              <header className="rw-detail__head">
                <div className="list-grow">
                  {readOnly ? <h2 className="rw-detail__title">{form.name}</h2> : (
                    <input aria-label="Template name" className="rw-detail__name" maxLength={MAX_NAME}
                           placeholder="Name this template" value={form.name} readOnly={busy}
                           onChange={(e) => edit({ name: e.target.value })} />
                  )}
                  <p className="rw-detail__meta">
                    <span className="rw-dot" />
                    {readOnly ? "Built in" : "Your template"} · {titled} {titled === 1 ? "section" : "sections"}
                  </p>
                </div>
                <div className="rw-detail__acts">
                  {viewed && readOnly ? (
                    <button id="template-duplicate" className="list-btn" type="button" disabled={busy}
                            onClick={() => unlessDirty(() => duplicate(viewed))}>
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>
                      Duplicate and edit
                    </button>
                  ) : (
                    <>
                      {viewed && (
                        <button aria-label="Delete template" title="Delete template" className="list-btn is-icon" type="button"
                                disabled={busy} onClick={() => { setDeleteError(""); setDeleting(true); }}>
                          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></svg>
                        </button>
                      )}
                      {dirty && (
                        <button className="list-btn" type="button" disabled={busy}
                                onClick={() => { view(viewedId!); focus.current = ".rw-detail__name"; }}>Discard</button>
                      )}
                      <button id="template-save" className="list-btn is-primary" type="button" disabled={cantSave}
                              onClick={() => void save()}>{fromMeeting ? "Save and use" : "Save"}</button>
                    </>
                  )}
                </div>
              </header>
              <div className="rw-detail__body">
                <div className="tp-label-row">
                  <span className="rw-label">Sections</span>
                  <span className="tp-hint">Each section becomes a heading in the brief.</span>
                </div>
                {readOnly ? (
                  <ol className="tp-secs">
                    {form.sections.map((s, i) => (
                      <li key={s.id}>
                        <span className="ed-num">{i + 1}</span>
                        <span>{s.title}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <>
                    <ol className="ed-sections">
                      {form.sections.map((s, i) => (
                        <li className="ed-sec" key={s.id} data-section={s.id}>
                          <span className="grip">
                            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.5" /><circle cx="15" cy="6" r="1.5" /><circle cx="9" cy="12" r="1.5" /><circle cx="15" cy="12" r="1.5" /><circle cx="9" cy="18" r="1.5" /><circle cx="15" cy="18" r="1.5" /></svg>
                          </span>
                          <span className="ed-num">{i + 1}</span>
                          <input className="ed-input" aria-label="Section title" placeholder="Section title" value={s.title} readOnly={busy}
                                 onChange={(e) => edit({ sections: form.sections.map((other) => other.id === s.id ? { ...other, title: e.target.value } : other) })} />
                          <button className="ed-mini" type="button" aria-label="Move up" disabled={busy || i === 0} onClick={() => move(i, i - 1)}>
                            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 15 6-6 6 6" /></svg>
                          </button>
                          <button className="ed-mini" type="button" aria-label="Move down" disabled={busy || i === form.sections.length - 1} onClick={() => move(i, i + 1)}>
                            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
                          </button>
                          <button className="ed-mini is-danger" type="button" aria-label="Remove section" disabled={busy} onClick={() => removeSection(i)}>
                            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
                          </button>
                        </li>
                      ))}
                    </ol>
                    <button className="ed-add" type="button" disabled={busy || form.sections.length >= MAX_SECTIONS} onClick={addSection}>
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
                      Add section
                    </button>
                    {untitled >= 0 && (
                      <p className="list-caption is-error" role="alert">
                        Section {untitled + 1} needs a title, or its hidden instructions would be lost. Name it or remove it.
                      </p>
                    )}
                    {twins && (
                      <p className="list-caption is-error" role="alert">
                        Sections {twins[0] + 1} and {twins[1] + 1} have the same title, so a brief would give both the same lines. Rename or remove one.
                      </p>
                    )}
                  </>
                )}
                <div className="tp-extra">
                  <label className="rw-label tp-extra__label" htmlFor={readOnly ? undefined : "tpl-notes"}>
                    Extra instructions <span className="tp-hint">optional</span>
                  </label>
                  {readOnly ? (
                    <p className="tp-none">{form.notes || "None. Parello writes each section from the transcript."}</p>
                  ) : (
                    <textarea className="ed-textarea" id="tpl-notes" rows={3} readOnly={busy} value={form.notes}
                              placeholder="For example: Keep it under 200 words. Write action items as tasks with an owner."
                              onChange={(e) => edit({ notes: e.target.value })} />
                  )}
                  <p className="list-caption">
                    {readOnly
                      ? "Built-in templates can’t be changed. Duplicate this one to make your own version."
                      : "Parello follows these instructions when it writes the brief."}
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      <ConfirmModal open={discarding !== null} title="Discard your changes?" confirmLabel="Discard"
                    onCancel={keepEditing}
                    onConfirm={() => { discarding?.(); setDiscarding(null); }}>
        Your changes to this template have not been saved.
      </ConfirmModal>
      <ConfirmModal open={deleting} title="Delete this template?" confirmLabel="Delete" busy={busy} error={deleteError}
                    onCancel={() => { if (!busy) setDeleting(false); }} onConfirm={() => void remove()}>
        {viewed?.builtin ? `“${viewed.name}” will go back to the original “${viewed.default_name}”.` : `“${viewed?.name}” will be removed.`}
        <span className="sub">Briefs you already made with it stay as they are.</span>
      </ConfirmModal>
    </div>
  );
}
