import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { api } from "../../api";
import { BriefPanel } from "../../components/BriefPanel";
import { SearchIcon } from "../../icons";
import type { Brief, BriefTemplate, Job } from "../../types";

/** The Brief tab's own body: reads a cached brief if one exists, offers to
 *  generate one otherwise, and always offers to regenerate -- a brief is a
 *  draft to redo when the transcript's speaker labels change or the model
 *  guessed wrong, not a one-shot artifact.
 *
 *  "Is a generation running" has two sources, combined: `localBusy` covers
 *  the request *this* tab just started, so the spinner appears instantly
 *  without waiting on a poll; `job.brief_generating` is the server's own
 *  answer, which is what makes the state survive navigating to History and
 *  back -- that unmounts this component entirely, so any local flag would
 *  otherwise be forgotten and the Generate button would come back enabled
 *  while the previous request was still running server-side.
 */
export function BriefTab({ jobId, job, onRefresh, defaultTemplate, onTemplate, focusPicker, onManage, actionsHost }: {
  jobId: string; job: Job; onRefresh: () => void;
  defaultTemplate: string; onTemplate?: (id: string) => void;
  focusPicker?: boolean; onManage?: () => void; actionsHost: HTMLElement | null;
}) {
  const [templates, setTemplates] = useState<BriefTemplate[]>([]);
  const [templateId, setTemplateId] = useState(defaultTemplate);
  const [language, setLanguage] = useState("auto");
  const [query, setQuery] = useState("");
  const [noMatches, setNoMatches] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  const pickerRef = useRef<HTMLSelectElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Settings can add or delete templates while this tab stays mounted.
    const load = () => api.listBriefTemplates().then((r) => setTemplates(r.templates)).catch(() => {});
    void load();
    window.addEventListener("brief-templates-changed", load);
    return () => window.removeEventListener("brief-templates-changed", load);
  }, []);
  // An unknown (e.g. deleted) saved choice falls back to the protocol.
  const chosen = templates.some((t) => t.id === templateId) ? templateId : "protocol";
  const [brief, setBrief] = useState<Brief | null | undefined>(undefined);   // undefined = loading
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasGenerating = useRef(false);

  const generating = localBusy || job.brief_generating;
  const ready = brief !== undefined && !generating;

  useEffect(() => { if (focusPicker && ready) pickerRef.current?.focus(); }, [focusPicker, ready]);

  // Search hides the brief's sections that do not mention the query.
  useEffect(() => {
    const needle = query.trim().toLowerCase();
    let shown = 0;
    panelRef.current?.querySelectorAll<HTMLElement>(".brief-section").forEach((section) => {
      section.hidden = Boolean(needle) && !(section.textContent ?? "").toLowerCase().includes(needle);
      if (!section.hidden) shown += 1;
    });
    setNoMatches(Boolean(needle) && shown === 0);
  }, [query, brief, ready]);

  async function copyBrief() {
    setCopyMessage("");
    const file = job.outputs.find((f) => f.name.endsWith(".brief.md"));
    try {
      if (!file) throw new Error("no brief file");
      await navigator.clipboard.writeText((await api.fileText(jobId, file.name)).text);
      setCopyMessage("Brief copied.");
    } catch {
      setCopyMessage("Could not copy the brief. Try again, or download it from the files below.");
    }
  }

  useEffect(() => {
    let cancelled = false;
    setBrief(undefined);
    setError(null);
    wasGenerating.current = job.brief_generating;
    api.getBrief(jobId)
      .then((b) => { if (!cancelled) setBrief(b); })
      .catch((err: Error) => { if (!cancelled) { setBrief(null); setError(err.message); } });
    return () => { cancelled = true; };
  }, [jobId]);

  // A generation that was already running when this tab mounted -- started
  // before navigating away, or from another tab -- is only visible through
  // `job.brief_generating`. The result lands on disk with nothing telling
  // *this* component to go read it, so watch for that flag falling back to
  // false and fetch then.
  useEffect(() => {
    let cancelled = false;
    if (job.brief_generating) {
      wasGenerating.current = true;
      return () => { cancelled = true; };
    }
    if (wasGenerating.current) {
      wasGenerating.current = false;
      api.getBrief(jobId)
        .then((b) => { if (!cancelled) setBrief(b); })
        .catch((err: Error) => { if (!cancelled) setError(err.message); });
    }
    return () => { cancelled = true; };
  }, [jobId, job.brief_generating]);

  async function generate() {
    setLocalBusy(true);
    setError(null);
    try {
      setBrief(await api.generateBrief(jobId, chosen, language));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLocalBusy(false);
      onRefresh();   // job list picks up brief_generating:false and the new outputs now, not on the next poll tick
    }
  }

  if (generating) {
    return (
      <div className="waiting">
        <span className="spinner" />
        <span>
          Generating with the local model… this can take a minute or more.
        </span>
      </div>
    );
  }

  if (brief === undefined) {
    return <div className="waiting"><span className="spinner" /><span>Loading…</span></div>;
  }

  return (
    <>
      {error && <div className="note err">{error}</div>}
      {brief && actionsHost && createPortal(
        <>
          <div className="find-wrap">
            <SearchIcon />
            <input type="search" placeholder="Find in brief" aria-label="Find in brief" value={query}
                   onChange={(e) => setQuery(e.target.value)} />
          </div>
          <button className="btn ghost sm" type="button" onClick={() => void copyBrief()}>Copy brief</button>
          {copyMessage && <span role="status">{copyMessage}</span>}
        </>,
        actionsHost,
      )}
      {brief?.source_status === "stale" && (
        <div className="note warn" role="status">This brief uses an older transcript. Regenerate to update it.</div>
      )}
      {brief?.source_status === "unknown" && (
        <div className="note warn" role="status">Transcript source could not be verified.</div>
      )}
      <div className="row" style={{ gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
        <label className="row" style={{ gap: 8 }}>
          <span className="list-sub" style={{ whiteSpace: "nowrap" }}>Template</span>
          <select ref={pickerRef} value={chosen} onChange={(e) => { setTemplateId(e.target.value); onTemplate?.(e.target.value); }}>
            {(templates.length ? templates : [{ id: "protocol", name: "Meeting protocol" }]).map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </label>
        <label className="row" style={{ gap: 8 }}>
          <span className="list-sub" style={{ whiteSpace: "nowrap" }}>Brief language</span>
          <select value={language} onChange={(e) => setLanguage(e.target.value)}>
            <option value="auto">Same as the transcript</option>
            <option value="en">English</option>
            <option value="de">German</option>
          </select>
        </label>
        <button className={brief ? "btn ghost sm" : "btn"} onClick={generate}>
          {brief ? "Regenerate brief" : "Generate brief"}
        </button>
      </div>
      <button type="button" className="list-btn is-plain" style={{ marginBottom: 16 }} onClick={onManage}>
        Manage templates
      </button>
      {brief ? (
        <>
          {brief.template && <p className="list-sub">Template used: {brief.template.name}</p>}
          {!!brief.negation_warnings?.length && (
            <div className="list-caption" role="note">
              <p>These lines may have lost a “not”. Check them against the transcript:</p>
              <ul>{brief.negation_warnings.map((line) => <li key={line}>{line}</li>)}</ul>
            </div>
          )}
          {noMatches && <p className="brief-empty" role="status">No matches. Try a different search.</p>}
          <div ref={panelRef}><BriefPanel brief={brief} /></div>
        </>
      ) : (
        <div className="brief-cta">
          <p>No brief yet. Generate one from the transcript and the speaker labels above.</p>
        </div>
      )}
    </>
  );
}
