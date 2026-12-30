import { useEffect, useRef, useState } from "react";

import { api } from "../../api";
import { BriefPanel } from "../../components/BriefPanel";
import { useCopy } from "../../components/DictationSheet";
import { Alert } from "../../components/ui/Alert";
import { toast } from "../../components/ui/Toast";
import { useLocalAiDownload } from "../../hooks/useLocalAiDownload";
import { jobDisplayTitle } from "../../format";
import { KEEP_RUNNING } from "../../models/preparationState";
import type { Brief, BriefTemplate, Job } from "../../types";
import { CopyTool, FindTool } from "./TranscriptTools";

interface Choice { template: string; language: string }

/** Requests that outlive this tab, by recording: leaving the tab does not stop them,
 *  and coming back finds them again. `watched`: a tab is open that will show the result. */
const writing = new Map<string, { run: Promise<Brief>; choice: Choice; watched: boolean }>();
/** The last tick being saved. They are saved one after another, so the last choice wins. */
const savingTicks = new Map<string, Promise<void>>();

/** Choices no brief was written with yet, by recording. */
const chosen = new Map<string, Partial<Choice>>();
/** Rewritten briefs the user was told about, so several ticks on one give one message. */
const reported = new Set<string>();

/** Selects a template picked in Templates for a recording's Brief tab. */
export function pickBriefTemplate(jobId: string, template: string) {
  chosen.set(jobId, { ...chosen.get(jobId), template });
}

const message = (reason: unknown) => reason instanceof Error ? reason.message : "Try again.";

/** Set while the model that writes briefs is known not to be on this Mac. */
export interface MissingModel { size: string | null; onInstalled: () => void }

/** Instead of "Generate brief", which could only fail. */
function ModelDownload({ model, size, onInstalled }: MissingModel & { model: string }) {
  const download = useLocalAiDownload(model, onInstalled, true);
  const shownSize = download.size ?? size;
  return (
    <div className="brief-cta">
      <p>The local AI model isn’t downloaded yet. Parello uses it to write briefs.</p>
      {download.busy ? (
        <>
          <p role="status">{download.other && `${download.other} · `}{download.progress}</p>
          {download.canCancel && <p className="list-caption">{KEEP_RUNNING}</p>}
          {download.canCancel && <button className="btn ghost" type="button" onClick={() => void download.cancel()}>Cancel download</button>}
        </>
      ) : (
        <button className="btn" type="button" onClick={() => void download.start()}>
          {download.again ? "Retry download" : shownSize ? `Download (${shownSize})` : "Download"}
        </button>
      )}
      {download.error && <p className="list-caption is-error" role="alert">{download.error}</p>}
    </div>
  );
}

interface Props {
  job: Job;
  onRefresh: () => void;
  speakerSlots: ReadonlyMap<string, number>;
  /** The local model that writes briefs. */
  model?: string;
  missingModel?: MissingModel;
  defaultTemplate: string;
  onTemplate?: (id: string) => void;
  /** Just back from Templates. `onPickerFocused` is called once the picker has the focus. */
  focusPicker?: boolean;
  onPickerFocused?: () => void;
  onManage?: () => void;
  onOpenModels?: () => void;
}

/** The Brief tab: shows the saved brief, writes one on request, and rewrites it when the
 *  template or language changes. Give it a `key` per recording: it never changes to another.
 *
 *  A brief being written is known from two places: `writing` for requests of this window,
 *  at once, and `job.brief_generating`, the server's answer, for anything else. */
export function BriefTab({ job, onRefresh, speakerSlots, model, missingModel, defaultTemplate, onTemplate, focusPicker, onPickerFocused, onManage, onOpenModels }: Props) {
  const jobId = job.id;
  const [templates, setTemplates] = useState<BriefTemplate[]>([]);
  const [brief, setBrief] = useState<Brief | null | undefined>(undefined);   // undefined = not loaded
  const [loadError, setLoadError] = useState("");
  const [failure, setFailure] = useState<{ why: string; choice: Choice } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Differs from the shown brief: picked before the first brief, in Templates, or being written. */
  const [choice, setChoice] = useState<Partial<Choice> | null>(chosen.get(jobId) ?? null);
  /** The choice of the last request that failed. */
  const failed = useRef<Choice | null>(null);
  /** Ticks not saved yet, and the brief they belong to. */
  const [picks, setPicks] = useState<ReadonlyMap<string, { done: boolean; of: string }>>(new Map());
  const [query, setQuery] = useState("");
  const [noMatches, setNoMatches] = useState(false);
  const [copied, copy] = useCopy(async () => {
    const file = job.outputs.find((f) => f.name.endsWith(".brief.md"));
    if (!file) throw new Error("no brief file");
    return (await api.fileText(jobId, file.name)).text;
  }, "Could not copy the brief. Try again, or use Open in Finder.");
  const picker = useRef<HTMLSelectElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const shown = useRef(brief);
  shown.current = brief;
  const wasGenerating = useRef(false);
  /** Had the focus when a brief was requested, which switches it off. */
  const asked = useRef<Element | null>(null);

  const generating = busy || job.brief_generating;
  const ready = brief !== undefined && !generating;

  useEffect(() => {
    // Settings can add or delete templates while this tab stays mounted.
    const load = () => api.listBriefTemplates().then((r) => setTemplates(r.templates)).catch(() => {});
    void load();
    window.addEventListener("brief-templates-changed", load);
    return () => window.removeEventListener("brief-templates-changed", load);
  }, []);

  async function load() {
    setLoadError("");
    try {
      await savingTicks.get(jobId);
      const saved = await api.getBrief(jobId);
      // An answer that is no newer than what is shown could be from before the last tick.
      if (!alive.current) return;
      setBrief((now) => now && (!saved || saved.generated_at <= now.generated_at) ? now : saved);
      // A rewrite failed before this brief was there: back to what it was made with.
      const wrong = failed.current;
      if (saved) setChoice((now) => now === wrong ? null : now);
    } catch (reason) {
      if (alive.current) setLoadError(message(reason));
    }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    if (writing.has(jobId)) void follow(true);
    return () => {
      alive.current = false;
      const request = writing.get(jobId);
      if (!request) return;
      request.watched = false;
      onRefresh();   // so other screens say at once that a brief is being written
    };
  }, []);

  // Written without a request of this window, for example before the app was reloaded.
  useEffect(() => {
    if (job.brief_generating) wasGenerating.current = true;
    else if (wasGenerating.current) {
      wasGenerating.current = false;
      void load();
    }
  }, [job.brief_generating]);

  useEffect(() => {
    if (!ready) return;
    if (focusPicker) {
      picker.current?.focus();
      onPickerFocused?.();
    } else if (asked.current instanceof HTMLElement && document.activeElement === document.body) {
      (asked.current.isConnected ? asked.current : picker.current)?.focus();
    }
    asked.current = null;
  }, [ready]);

  // Search hides the sections that do not mention the query. The head always stays.
  useEffect(() => {
    const needle = query.trim().toLowerCase();
    const has = (part: Element) => (part.textContent ?? "").toLowerCase().includes(needle);
    let found = false;
    panel.current?.querySelectorAll<HTMLElement>(".bf-head, .bf-sec").forEach((part) => {
      if (has(part)) found = true;
      if (part.matches(".bf-sec")) part.hidden = !has(part);
    });
    setNoMatches(Boolean(needle) && !found);
  }, [query, brief]);

  // What the selector shows is what is sent, so a chosen or default template that is not
  // offered (deleted, or the list has not loaded) does not count. Only the brief's own stays.
  const options: { id: string; name: string }[] = templates.length ? [...templates] : [{ id: "protocol", name: "Meeting protocol" }];
  const offered = (id?: string) => options.some((t) => t.id === id) ? id : undefined;
  const own = brief ? brief.template?.id ?? "protocol" : undefined;
  const current: Choice = {
    template: offered(choice?.template) ?? own ?? offered(defaultTemplate) ?? "protocol",
    language: choice?.language ?? brief?.language ?? "auto",
  };
  /** The brief's own template no longer exists, so it cannot be used again. */
  const deleted = templates.length > 0 && !offered(current.template);
  const retry = failure && (!templates.length || offered(failure.choice.template)) ? failure.choice : current;
  if (brief?.template && !offered(current.template)) {
    options.push({ id: current.template, name: `${brief.template.name}${deleted ? " (deleted)" : ""}` });
  }

  function choose(change: Partial<Choice>) {
    if (change.template) onTemplate?.(change.template);
    if (brief) { write({ ...current, ...change }); return; }
    const next = { ...choice, ...change };
    chosen.set(jobId, next);
    setChoice(next);
  }

  function write(next: Choice) {
    if (generating) return;
    asked.current = document.activeElement;
    if (brief) chosen.delete(jobId); else chosen.set(jobId, next);   // a failed first brief keeps its choice
    const send = () => api.generateBrief(jobId, next.template, next.language);
    const ticks = savingTicks.get(jobId);
    const run = ticks ? ticks.then(send) : send();
    const request = { run, choice: next, watched: true };
    writing.set(jobId, request);
    run.then(() => { chosen.delete(jobId); }, (reason) => {
      if (!request.watched) toast(`Couldn’t write the brief for “${jobDisplayTitle(job)}”. ${message(reason)}`, true);
    }).finally(() => {
      writing.delete(jobId);
      onRefresh();   // the job list picks up the new state now, not on the next poll
    });
    void follow(false);
  }

  /** Show the running request and its result. `joined`: it was started before this tab was opened. */
  async function follow(joined: boolean) {
    const request = writing.get(jobId)!;
    request.watched = true;
    setBusy(true);
    setFailure(null);
    failed.current = null;
    setChoice(request.choice);
    try {
      let next: Brief | null = await request.run;
      // The transcript may have changed since the request; only the saved copy says so.
      if (joined) next = await api.getBrief(jobId).catch(() => next);
      if (!alive.current) return;
      const before = shown.current;
      if (before && next) {
        const name = next.template?.name ?? "Meeting protocol";
        toast(name === (before.template?.name ?? "Meeting protocol") ? "Brief updated" : `Brief rewritten as “${name}”`);
      }
      setBrief(next);
      setLoadError("");
      setChoice(null);
    } catch (reason) {
      if (!alive.current) return;
      failed.current = request.choice;
      setFailure({ why: message(reason), choice: request.choice });
      if (shown.current) setChoice(null);   // back to what the shown brief was made with
    }
    setBusy(false);
  }

  function tick(key: string, done: boolean) {
    if (!brief) return;
    const pick = { done, of: brief.generated_at };
    setPicks((all) => new Map(all).set(key, pick));
    const save = async () => {
      try {
        const saved = await api.tickBriefTask(jobId, key, done, pick.of);
        if (alive.current) setBrief((now) => now?.generated_at === saved.generated_at ? saved : now);
      } catch {
        const saved = await api.getBrief(jobId).catch(() => null);
        if (saved && alive.current) setBrief(saved);
        const title = jobDisplayTitle(job);
        if (!saved || saved.generated_at === pick.of) {
          toast(alive.current ? "The tick could not be saved. Try again." : `A tick in the brief for “${title}” could not be saved.`, true);
        } else if (!reported.has(`${jobId} ${pick.of}`)) {
          reported.add(`${jobId} ${pick.of}`);
          toast(alive.current ? "This brief was rewritten in the meantime. The newer one is shown, without your last ticks."
            : `The brief for “${title}” was rewritten in the meantime. Your last ticks were not saved.`, true);
        }
      }
      setPicks((all) => {
        if (all.get(key) !== pick) return all;   // chosen again since
        const rest = new Map(all);
        rest.delete(key);
        return rest;
      });
    };
    const saving = (savingTicks.get(jobId) ?? Promise.resolve()).then(save);
    savingTicks.set(jobId, saving);
    void saving.then(() => { if (savingTicks.get(jobId) === saving) savingTicks.delete(jobId); });
  }

  /** The brief as the user last ticked it. */
  function ticked(saved: Brief): Brief {
    const done = new Set(saved.done);
    picks.forEach((pick, key) => {
      if (pick.of !== saved.generated_at) return;
      if (pick.done) done.add(key); else done.delete(key);
    });
    return { ...saved, done: [...done] };
  }

  const status = (
    <div className="bf-skel__status" role="status">
      <span className="spin" />Writing the brief{model && ` with ${model}`} on this Mac…
    </div>
  );

  return (
    <>
      <div className="reader-section-head rt-head">
        <h3>Meeting brief</h3>
        {brief && (
          <div className="rt-tools" role="toolbar" aria-label="Meeting brief tools">
            <FindTool label="Find in brief" query={query} onQuery={setQuery} />
            <span className="rt-sep" aria-hidden="true" />
            <CopyTool label="Copy brief" copied={copied} onCopy={copy} />
          </div>
        )}
      </div>
      {loadError && (
        <Alert tone="error" title="Couldn’t load the brief"
               actions={<button className="fb-btn is-primary" type="button" onClick={() => void load()}>Try again</button>}>
          {loadError}
        </Alert>
      )}
      {brief === undefined ? !loadError && <div className="waiting"><span className="spinner" /><span>Loading…</span></div> : (
        <>
          <div className="bf-controls">
            <label className="bf-field">
              <span>Template</span>
              <select ref={picker} value={current.template} disabled={generating} onChange={(e) => choose({ template: e.target.value })}>
                {options.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
            <label className="bf-field">
              <span>Language</span>
              <select value={current.language} disabled={generating || deleted} onChange={(e) => choose({ language: e.target.value })}>
                <option value="auto">Same as the transcript</option>
                <option value="en">English</option>
                <option value="de">German</option>
              </select>
            </label>
            <div className="bf-controls__end">
              <button className="bf-link" type="button" onClick={onManage}>Manage templates</button>
              {brief && (
                <button className="btn ghost sm bf-regen" type="button" disabled={generating || deleted} onClick={() => write(current)}>
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></svg>
                  Regenerate
                </button>
              )}
            </div>
          </div>
          {deleted && !generating && (
            <div className="note info" role="status">The template “{brief?.template?.name}” was deleted. Choose another one to rewrite this brief.</div>
          )}
          {failure && (
            <Alert tone="error" title="Couldn’t write the brief" actions={
              <>
                {onOpenModels && <button className="fb-btn" type="button" onClick={onOpenModels}>Open Models</button>}
                <button className="fb-btn is-primary" type="button" disabled={generating || (deleted && retry === current)} onClick={() => write(retry)}>Try again</button>
              </>
            }>
              {failure.why}
            </Alert>
          )}
          {brief ? (
            <>
              {generating && status}
              {brief.source_status === "stale" && (
                <div className="note warn" role="status">This brief uses an older transcript. Regenerate to update it.</div>
              )}
              {brief.source_status === "unknown" && (
                <div className="note warn" role="status">Transcript source could not be verified.</div>
              )}
              {noMatches && <p className="brief-empty" role="status">No matches. Try a different search.</p>}
              <div ref={panel} aria-busy={generating}>
                <BriefPanel brief={ticked(brief)} speakerSlots={speakerSlots} duration={job.duration}
                            imported={job.origin === "upload"} onTick={generating ? undefined : tick} />
              </div>
            </>
          ) : generating ? (
            <div className="bf-doc bf-skel" aria-busy="true">
              {status}
              <i style={{ width: "22%" }} />
              <i style={{ width: "58%", height: 12 }} />
              <b />
              <i style={{ width: "16%" }} />
              <i />
              <i />
              <i style={{ width: "72%" }} />
              <b />
              <i style={{ width: "18%" }} />
              <i style={{ width: "84%" }} />
              <i style={{ width: "66%" }} />
            </div>
          ) : missingModel && model ? (
            <ModelDownload model={model} {...missingModel} />
          ) : (
            <div className="brief-cta">
              <p>No brief yet. Generate one from the transcript and the speaker labels above.</p>
              <button className="btn" type="button" onClick={() => write(current)}>Generate brief</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
