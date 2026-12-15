/** One job: playback, the transcript, speaker renaming and the downloads.
 *
 *  The transcript is fetched once per job and kept while the job polls, so a
 *  running job's progress can update without discarding the reader's state --
 *  the old UI had to compare data attributes on the DOM to achieve the same.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { api } from "../api";
import { BriefPanel } from "../components/BriefPanel";
import { CheckIcon, ChevLeft, SearchIcon } from "../icons";
import { nativeBridge } from "../dictation/nativeBridge";
import { fmtDur, formatCaptureGap, isActive, jobDisplayTitle, provenanceLine } from "../format";
import type { Brief, BriefTemplate, Job, Transcript, TranscriptLine } from "../types";

function transcriptText(lines: TranscriptLine[]): string {
  return lines.map((line) => {
    const text = line.text?.trim() ?? "";
    return text ? `${line.speaker ? `${line.speaker}: ` : ""}${text}` : "";
  }).filter(Boolean).join("\n");
}

interface Props {
  jobId: string;
  jobs: Job[];
  briefTemplate?: string;
  onBriefTemplate?: (id: string) => void;
  /** Open on the Brief tab with the template picker focused (returning from Templates). */
  openBrief?: boolean;
  onManageTemplates?: () => void;
  onBack: () => void;
  onOpenJob?: (id: string) => void;
  onRefresh: () => void;
  speakerPackReady?: boolean;
  speakerPackMissing?: boolean;
}

type ReaderTab = "transcript" | "brief";

const JOB_STATUS_ORDER: Record<Job["status"], number> = {
  queued: 0,
  running: 1,
  done: 2,
  error: 2,
  cancelled: 2,
  interrupted: 2,
};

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
function BriefTab({ jobId, job, onRefresh, defaultTemplate, onTemplate, focusPicker, onManage, actionsHost }: {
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

/** The last line that has started but not yet ended, by binary search --
 *  a transcript can run to thousands of lines and this fires on timeupdate. */
export function lineAt(lines: TranscriptLine[], t: number): number {
  let lo = 0, hi = lines.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found >= 0 && lines[found].end < t ? -1 : found;
}

/** Speaker -> color slot. Speakers seen before keep their slot through edits; a new
 *  speaker takes the lowest slot no present speaker uses. */
export function speakerColors(previous: ReadonlyMap<string, number>, speakers: string[]) {
  const next = new Map<string, number>();
  for (const name of speakers) {
    const slot = previous.get(name);
    if (slot !== undefined) next.set(name, slot);
  }
  for (const name of speakers) {
    if (next.has(name)) continue;
    const used = new Set(next.values());
    let slot = 0;
    while (used.has(slot)) slot += 1;
    next.set(name, slot);
  }
  return next;
}

/** Only four colours exist, so a fifth speaker and beyond reuse them in order
 *  (the ribbon, line names and chips all go through this). */
export const speakerClass = (slot: number | undefined) => `slot-${(slot ?? 0) % 4}`;

export function speakerRibbonTurns(lines: TranscriptLine[], duration: number,
                                   colors?: ReadonlyMap<string, number>) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const speakers = [...new Set(lines.map((line) => line.speaker).filter((name): name is string => !!name))];
  const slots = colors ?? speakerColors(new Map(), speakers);
  return lines.flatMap((line, index) => {
    if (!line.speaker || !Number.isFinite(line.start) || !Number.isFinite(line.end)) return [];
    const start = Math.max(0, Math.min(duration, line.start));
    const end = Math.max(start, Math.min(duration, line.end));
    if (end <= start) return [];
    return [{ index, speaker: line.speaker, speakerIndex: slots.get(line.speaker) ?? 0,
      left: start / duration * 100, width: (end - start) / duration * 100 }];
  });
}

function transcriptState(job: Job, script: Transcript | null): string {
  if (job.status === "interrupted" || job.stage === "interrupted") return "Interrupted";
  if (isActive(job)) {
    if (job.origin !== "live") return job.stage_label;
    return job.stage === "diarizing" ? "Identifying speakers…" : "Refining the transcript…";
  }
  if (script?.kind === "draft" || script?.kind === "live") return "Draft";
  if (job.status === "done" && script && script.kind !== "none") return "Final";
  if (script?.kind === "none") return "No transcript";
  if (job.status === "cancelled") return "Cancelled";
  if (job.status === "error") return "Failed";
  return job.stage_label;
}

export function relatedVersions(jobs: Job[], selectedId: string): Job[] {
  const byId = new Map<string, Job>();
  for (const job of jobs) {
    if (!byId.has(job.id)) byId.set(job.id, job);
  }
  if (!byId.has(selectedId)) return [];

  const neighbors = new Map<string, Set<string>>();
  for (const id of byId.keys()) neighbors.set(id, new Set());
  for (const job of byId.values()) {
    if (!job.retry_of || !byId.has(job.retry_of)) continue;
    neighbors.get(job.id)?.add(job.retry_of);
    neighbors.get(job.retry_of)?.add(job.id);
  }

  const visited = new Set([selectedId]);
  const pending = [selectedId];
  while (pending.length) {
    const current = pending.pop()!;
    for (const neighbor of neighbors.get(current) ?? []) {
      if (visited.has(neighbor)) continue;
      visited.add(neighbor);
      pending.push(neighbor);
    }
  }

  return [...visited]
    .map((id) => byId.get(id)!)
    .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

function versionStatus(job: Job): string {
  if (job.status === "interrupted" || job.stage === "interrupted") return "Interrupted";
  if (isActive(job)) return "Refining";
  if (job.status === "done") return "Final";
  if (job.status === "cancelled") return "Cancelled";
  return "Failed";
}

function versionDate(job: Job): string {
  return new Date((job.created_at || 0) * 1000).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function Highlighted({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + needle.length)}</mark>
      {text.slice(i + needle.length)}
    </>
  );
}

/** The speaker name on a transcript line, as a button that opens a menu of
 *  the other speakers plus a new one. Events stop here so picking a speaker
 *  never also seeks the line. */
function LineSpeaker({ speaker, speakers, onPick }: {
  speaker: string;
  speakers: string[];
  onPick: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const pick = (name: string) => { setOpen(false); onPick(name); };
  const root = useRef<HTMLSpanElement>(null);
  // A click anywhere else closes the menu. Not onBlur: Safari does not focus a clicked button.
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  return (
    <span className="line-speaker" ref={root}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") setOpen(false);
          }}>
      <button type="button" className="who" aria-label="Change speaker for this line"
              aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {speaker}
      </button>
      {open && (
        <span role="menu" aria-label="Speakers" className="line-speaker-menu">
          {speakers.filter((name) => name !== speaker).map((name) => (
            <button key={name} type="button" role="menuitem" onClick={() => pick(name)}>{name}</button>
          ))}
          <button type="button" role="menuitem" onClick={() => {
            const name = window.prompt("Name for the new speaker")?.trim();
            if (name) pick(name);
            else setOpen(false);
          }}>New speaker…</button>
        </span>
      )}
    </span>
  );
}

function SpeakerChips({ speakers, slots, onRename, canReset, onReset }: {
  speakers: string[];
  slots: ReadonlyMap<string, number>;
  onRename: (from: string, to: string) => void;
  canReset?: boolean;
  onReset?: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);

  if (!speakers.length) return null;

  return (
    <div className="spk">
      <span className="lbl">Speakers:</span>
      {speakers.map((name) =>
        editing === name ? (
          <input
            key={name}
            autoFocus
            defaultValue={name}
            aria-label={`Rename ${name}`}
            onFocus={(e) => e.target.select()}
            onBlur={(e) => {
              const value = e.target.value.trim();
              setEditing(null);
              if (value && value !== name) onRename(name, value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                e.currentTarget.value = name;   // blur then sees no change
                e.currentTarget.blur();
              }
            }}
          />
        ) : (
          <button key={name} className={`who ${speakerClass(slots.get(name))}`} title="Click to rename"
                  onClick={() => setEditing(name)}>
            <span className="dot" aria-hidden="true" />{name}
          </button>
        ),
      )}
      {canReset && <button type="button" className="btn ghost sm" onClick={onReset}>Reset speakers</button>}
    </div>
  );
}

export function Reader({ jobId, jobs, briefTemplate, onBriefTemplate, openBrief, onManageTemplates, onBack, onOpenJob, onRefresh, speakerPackReady, speakerPackMissing }: Props) {
  const [storedJob, setStoredJob] = useState<Job | null>(null);
  const [jobLoadFailure, setJobLoadFailure] = useState<{ jobId: string; message: string } | null>(null);
  const [jobLoadRetry, setJobLoadRetry] = useState(0);
  const [transcriptLoad, setTranscriptLoad] = useState<{
    jobId: string; transcript: Transcript | null; loading: boolean; error?: string;
  } | null>(null);
  const [draftTranscriptLoad, setDraftTranscriptLoad] = useState<{
    jobId: string; transcript: Transcript | null; loading: boolean; error?: string;
  } | null>(null);
  const [transcriptLoadRetry, setTranscriptLoadRetry] = useState(0);
  const [draftTranscriptRetry, setDraftTranscriptRetry] = useState(0);
  const [transcriptVersion, setTranscriptVersion] = useState<"final" | "draft" | "polished">("final");
  const [filter, setFilter] = useState("");
  const [playing, setPlaying] = useState(-1);
  const [playhead, setPlayhead] = useState(0);
  const [tab, setTab] = useState<ReaderTab>(openBrief ? "brief" : "transcript");
  const [briefActions, setBriefActions] = useState<HTMLElement | null>(null);
  const [transcriptActionMessage, setTranscriptActionMessage] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [speakerRenameError, setSpeakerRenameError] = useState("");
  const [transcriptRevision, setTranscriptRevision] = useState(0);
  const [polishedLoad, setPolishedLoad] = useState<{ jobId: string; transcript: Transcript } | null>(null);
  const [polishRevision, setPolishRevision] = useState(0);
  const [polishBusy, setPolishBusy] = useState(false);
  const [polishError, setPolishError] = useState("");
  const wasPolishing = useRef(false);
  const player = useRef<HTMLAudioElement>(null);
  const scriptBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTranscriptVersion("final");
    setPlaying(-1);
    setPlayhead(0);
  }, [jobId]);

  // `jobs` repolls on its own cadence; the reader follows it rather than
  // running a second timer of its own.
  const fromList = jobs.find((j) => j.id === jobId);
  const status = fromList?.status;
  const versions = useMemo(() => relatedVersions(jobs, jobId), [jobs, jobId]);
  // A new route can render before its fetch resolves. Never let the previous
  // meeting's transcript, audio or exports remain attached to the new id.
  const polledJobIsNewer = fromList?.id === jobId && storedJob?.id === jobId
    && (fromList.status === storedJob.status
      ? fromList.elapsed >= storedJob.elapsed
      : JOB_STATUS_ORDER[fromList.status] > JOB_STATUS_ORDER[storedJob.status]);
  const job = storedJob?.id === jobId
    ? (polledJobIsNewer ? { ...storedJob, ...fromList } : storedJob)
    : null;
  const currentTranscriptLoad = transcriptLoad?.jobId === jobId ? transcriptLoad : null;
  const script = currentTranscriptLoad?.transcript ?? null;
  const currentDraftLoad = draftTranscriptLoad?.jobId === jobId ? draftTranscriptLoad : null;
  const draftScript = currentDraftLoad?.transcript ?? null;
  const hasSavedLiveDraft = !!job && job.origin === "live" && job.status === "done"
    && job.outputs.some((file) => file.name.endsWith(".live.json"));
  const hasFinal = !!script && script.kind !== "none" && script.kind !== "draft";
  const hasDraftVersion = hasFinal && !!draftScript?.lines.length;
  const polishedScript = polishedLoad?.jobId === jobId && polishedLoad.transcript?.kind === "polished" ?  polishedLoad.transcript : null;
  const hasPolished = hasFinal && !!polishedScript;
  const hasTranscriptVersions = Number(hasFinal) + Number(hasDraftVersion) + Number(hasPolished) > 1;
  const shownVersion = transcriptVersion === "draft" && hasDraftVersion ? "draft"
    : transcriptVersion === "polished" && hasPolished ? "polished" : "final";
  const activeScript = shownVersion === "draft" ? draftScript : shownVersion === "polished" ? polishedScript : script;
  const polishing = polishBusy || !!(fromList ?? job)?.polish_generating;
  const transcriptError = currentTranscriptLoad?.error;
  const transcriptBusy = !!job && (job.origin === "live" || job.status === "done")
    && (!currentTranscriptLoad || currentTranscriptLoad.loading);
  const jobError = jobLoadFailure?.jobId === jobId ? jobLoadFailure.message : null;

  useEffect(() => {
    let cancelled = false;
    api.getJob(jobId)
      .then((j) => {
        if (!cancelled) {
          setStoredJob(j);
          setJobLoadFailure(null);
        }
      })
      .catch((reason: Error) => {
        if (!cancelled) {
          setJobLoadFailure({ jobId, message: reason.message || "The meeting could not be loaded." });
        }
      });
    return () => { cancelled = true; };
  }, [jobId, status, jobLoadRetry]);

  useEffect(() => {
    if (!job) return;
    if (job.origin !== "live" && job.status !== "done") {
      setTranscriptLoad((current) => current?.jobId === jobId
        ? { ...current, transcript: null, loading: false, error: undefined }
        : { jobId, transcript: null, loading: false });
      return;
    }
    let cancelled = false;
    setTranscriptLoad((current) => ({
      jobId,
      transcript: current?.jobId === jobId ? current.transcript : null,
      loading: true,
    }));
    api.transcript(job.id)
      .then((transcript) => {
        if (!cancelled) setTranscriptLoad({ jobId, transcript, loading: false });
      })
      .catch((reason: Error) => {
        if (!cancelled) {
          setTranscriptLoad((current) => ({
            jobId,
            transcript: current?.jobId === jobId ? current.transcript : null,
            loading: false,
            error: reason.message || "The transcript could not be loaded.",
          }));
        }
      });
    return () => { cancelled = true; };
  }, [jobId, job?.id, job?.origin, job?.status, transcriptLoadRetry]);

  useEffect(() => {
    if (!job || !hasSavedLiveDraft) {
      setDraftTranscriptLoad(null);
      return;
    }
    let cancelled = false;
    setDraftTranscriptLoad({ jobId, transcript: null, loading: true });
    api.transcript(job.id, "draft")
      .then((transcript) => {
        if (!cancelled) setDraftTranscriptLoad({ jobId, transcript, loading: false });
      })
      .catch((reason: Error) => {
        if (!cancelled) setDraftTranscriptLoad({
          jobId, transcript: null, loading: false,
          error: reason.message || "The saved live draft could not be loaded.",
        });
      });
    return () => { cancelled = true; };
  }, [jobId, job?.id, hasSavedLiveDraft, draftTranscriptRetry]);

  const hasPolishedFile = !!job?.outputs.some((file) => file.name.endsWith(".polished.json"));
  // A polished copy can exist from an earlier run, so look for it whenever the
  // final transcript, its speakers or a running polish change.
  useEffect(() => {
    if (!hasPolishedFile) return;
    let cancelled = false;
    api.transcript(jobId, "polished")
      .then((transcript) => { if (!cancelled) setPolishedLoad({ jobId, transcript }); })
      .catch(() => { if (!cancelled) setPolishedLoad(null); });
    return () => { cancelled = true; };
  }, [jobId, hasPolishedFile, transcriptRevision, polishRevision]);

  // A polish started before leaving the reader is only visible through the
  // polled flag; reload the polished copy when it falls back to false.
  const polishFlag = !!(fromList ?? job)?.polish_generating;
  useEffect(() => {
    if (polishFlag) wasPolishing.current = true;
    else if (wasPolishing.current) {
      wasPolishing.current = false;
      setPolishRevision((n) => n + 1);
    }
  }, [polishFlag]);

  const lines = useMemo(() => activeScript?.lines ?? [], [activeScript]);
  const duration = job?.duration && job.duration > 0
    ? job.duration : Math.max(0, ...lines.map((line) => line.end));
  // Color slots live for the open job, so renames, merges and line moves do not
  // re-color everyone; leaving the job or Reset speakers starts fresh.
  const speakerColorSlots = useRef(new Map<string, number>());
  const speakerColorJob = useRef(jobId);
  const ribbonTurns = useMemo(() => {
    if (speakerColorJob.current !== jobId) {
      speakerColorJob.current = jobId;
      speakerColorSlots.current = new Map();
    }
    const speakers = [...new Set(lines.map((line) => line.speaker).filter((name): name is string => !!name))];
    speakerColorSlots.current = speakerColors(speakerColorSlots.current, speakers);
    return speakerRibbonTurns(lines, duration, speakerColorSlots.current);
  }, [jobId, lines, duration]);

  const onTimeUpdate = useCallback(() => {
    const audio = player.current;
    if (!audio || !lines.length) return;
    setPlayhead(audio.currentTime);
    setPlaying(lineAt(lines, audio.currentTime));
  }, [lines]);

  const seekRibbon = (time: number) => {
    if (!player.current || !duration) return;
    const bounded = Math.max(0, Math.min(duration, time));
    player.current.currentTime = bounded;
    setPlayhead(bounded);
    setPlaying(lineAt(lines, bounded));
  };

  // Keep the active line in view without fighting a manual scroll: only move
  // when it has actually left the box.
  useEffect(() => {
    if (playing < 0) return;
    const box = scriptBox.current;
    const el = box?.querySelector<HTMLElement>(`[data-i="${playing}"]`);
    if (!box || !el) return;
    if (el.offsetTop < box.scrollTop || el.offsetTop > box.scrollTop + box.clientHeight - 40) {
      box.scrollTop = el.offsetTop - box.clientHeight / 2;
    }
  }, [playing]);

  useEffect(() => setPlaying(-1), [jobId]);

  // Every speaker edit ends the same way: reload the transcript and bump the
  // revision so an open brief re-checks whether it is out of date.
  async function editSpeakers(save: () => Promise<unknown>) {
    setSpeakerRenameError("");
    try {
      await save();
      const fresh = await api.transcript(jobId);
      setTranscriptLoad({ jobId, transcript: fresh, loading: false });
      setTranscriptRevision((revision) => revision + 1);
      onRefresh();
    } catch (err) {
      setSpeakerRenameError(err instanceof Error ? err.message : "Speaker names could not be saved.");
    }
  }

  async function rename(from: string, to: string) {
    const merge = (activeScript?.speakers ?? []).includes(to);
    if (merge && !window.confirm(
      `Merge ${from} into ${to}? Their lines will be combined. You can undo this with Reset speakers.`)) return;
    const slot = speakerColorSlots.current.get(from);
    const name = to.split(/\s+/).filter(Boolean).join(" ");   // the server's cleaned name
    if (!merge && slot !== undefined) speakerColorSlots.current.set(name, slot);
    await editSpeakers(() => api.renameSpeakers(jobId, { [from]: to }, merge));
  }

  const setLineSpeaker = (index: number, name: string) =>
    editSpeakers(() => api.setLineSpeaker(jobId, index, name));

  async function resetSpeakers() {
    if (!window.confirm("Reset all speaker names and changes to what Parello first detected?")) return;
    speakerColorSlots.current = new Map();
    await editSpeakers(() => api.resetSpeakers(jobId));
  }

  async function cancel() {
    await api.cancelJob(jobId).catch((err: Error) => alert(err.message));
    onRefresh();
  }

  async function retryRefinement(model?: string, addSpeakers = false) {
    setRetrying(true);
    setRetryError("");
    try {
      const next = await (addSpeakers ? api.addSpeakerLabels(jobId)
        : model ? api.retryJob(jobId, model) : api.retryJob(jobId));
      onRefresh();
      onOpenJob?.(next.id);
    } catch (reason) {
      setRetryError(reason instanceof Error ? reason.message : "A new transcript could not be started.");
    } finally {
      setRetrying(false);
    }
  }

  async function polish() {
    if (polishing) return;
    setPolishBusy(true);
    setPolishError("");
    try {
      setPolishedLoad({ jobId, transcript: await api.polishTranscript(jobId) });
    } catch (err) {
      setPolishError(err instanceof Error ? err.message : "The transcript could not be polished.");
    } finally {
      setPolishBusy(false);
      onRefresh();
    }
  }

  async function copyTranscript() {
    setTranscriptActionMessage("");
    try {
      await navigator.clipboard.writeText(transcriptText(lines));
      setTranscriptActionMessage("Transcript copied.");
    } catch {
      setFilter("");
      setTranscriptActionMessage("Could not copy. Search cleared so the full transcript is visible for manual copying.");
    }
  }

  async function openTranscriptInFinder() {
    setTranscriptActionMessage("");
    try {
      await nativeBridge.openOutputFolder(jobId);
      setTranscriptActionMessage("Transcription folder opened in Finder.");
    } catch (reason) {
      setTranscriptActionMessage(reason instanceof Error ? reason.message : "The transcription folder could not be opened in Finder.");
    }
  }

  if (!job) {
    return (
      <div className="col wide">
        {jobError ? (
          <div className="note err" role="alert">
            <p>Could not load this meeting: {jobError}</p>
            <button className="btn ghost sm" type="button" onClick={() => setJobLoadRetry((n) => n + 1)}>
              Retry loading meeting
            </button>
            <button className="btn ghost sm" type="button" onClick={onBack}>Back to history</button>
          </div>
        ) : <div className="empty">Loading meeting…</div>}
      </div>
    );
  }

  const active = isActive(job);
  const provenance = provenanceLine(job);
  const transcriptVisible = lines.length > 0;
  const versionIndex = versions.findIndex((version) => version.id === jobId);
  const versionNumber = versionIndex >= 0 ? versionIndex + 1 : 1;
  const hasBrief = job.outputs.some((f) => f.name.endsWith(".brief.json") || f.name.endsWith(".brief.md"));
  const retryInProgress = jobs.some((candidate) => candidate.retry_of === job.id && isActive(candidate));

  return (
    <div className="col wide" data-reader>
      <div className="page-head">
        <button className="back" aria-label="Back to history" title="Back to history" onClick={onBack}><ChevLeft /></button>
        <h1>{jobDisplayTitle(job)}</h1>
        {hasBrief && (
          <span className="brief-badge"><CheckIcon />Brief generated</span>
        )}
        {job.cancellable && !(job.origin === "live" && active && transcriptVisible) && (
          <button className="btn ghost danger sm" onClick={cancel}>Cancel</button>
        )}
        {job.retryable && job.status !== "done" && (
          <button className="btn ghost sm" type="button" onClick={() => void retryRefinement()}
                  disabled={retrying || retryInProgress}>
            {retrying || retryInProgress ? "New version in progress…" : "Retry"}
          </button>
        )}
        {job.retryable && job.status === "done" && !job.speaker_labels_failed && (
          <button className="btn ghost sm" type="button" onClick={() => void retryRefinement()}
                  disabled={retrying || retryInProgress}>
            {retrying || retryInProgress ? "New version in progress…" : "Transcribe again"}
          </button>
        )}
        {speakerPackReady && job.retryable && job.status === "done" && !job.no_speech && job.mode === "transcribe" && (
          <button className="btn ghost sm" type="button" disabled={retrying || retryInProgress}
            onClick={() => void retryRefinement(undefined, true)}>
            Add speaker labels
          </button>
        )}
      </div>

      {job.status === "done" && job.no_speech && (
        <div className="note" role="status">No speech was detected in this recording. The audio is saved.</div>
      )}
      {job.speaker_labels_failed && (
        <div className="note">
          <span role="status">Speaker labels couldn’t be added. Your transcript is ready.</span>{" "}
          {job.retryable && (
            <button className="btn ghost sm" type="button" disabled={retrying || retryInProgress}
              onClick={() => void retryRefinement()}>
              {retrying || retryInProgress ? "New version in progress…" : "Retry speaker labels"}
            </button>
          )}
        </div>
      )}
      {job.status === "done" && !job.no_speech && ((job.speaker_labels_pending && !speakerPackReady)
        || (speakerPackMissing && job.mode === "transcribe")) && (
        <div className="note" role="status">
          Your transcript is ready. Download speaker labels from Home to add them to this recording.
        </div>
      )}

      {lines.length > 0 && (
        <div className="reader-toolbar" role="group" aria-label="Transcript tools">
          {job.status === "done" && (
            <div className="tabs" aria-label="Reader section">
              <button type="button" aria-pressed={tab === "transcript"}
                      onClick={() => setTab("transcript")}>Transcript</button>
              <button type="button" aria-pressed={tab === "brief"}
                      onClick={() => setTab("brief")}>Brief</button>
            </div>
          )}
          {job.status === "done" && (
            <button className="btn ghost sm" type="button"
                    onClick={() => void openTranscriptInFinder()}>
              Open in Finder
            </button>
          )}
        </div>
      )}

      <div className="provenance reader-provenance">
        Version {versionNumber} · {job.id} · {provenance || `Source: ${job.filename}`}
      </div>

      {versions.length > 1 && (
        <label className="reader-version">
          <span>Transcript version</span>
          <select
            aria-label="Transcript version"
            value={job.id}
            disabled={!onOpenJob}
            onChange={(event) => onOpenJob?.(event.target.value)}
          >
            {versions.map((version, index) => (
              <option key={version.id} value={version.id}>
                Version {index + 1} · {versionStatus(version)} · {versionDate(version)} · #{version.id.slice(-6)}
              </option>
            ))}
          </select>
        </label>
      )}

      {jobLoadFailure?.jobId === jobId && (
        <div className="note err" role="alert">
          Could not refresh this meeting: {jobLoadFailure.message}{" "}
          <button className="btn ghost sm" type="button" onClick={() => setJobLoadRetry((n) => n + 1)}>
            Retry loading meeting
          </button>
        </div>
      )}

      <div className="reader-state" role={active && transcriptVisible ? "status" : undefined}
           aria-label="Transcript state">
        <strong>{shownVersion === "polished" ? "Polished" : hasPolished && shownVersion === "final" ? "Original" : transcriptState(job, activeScript)}</strong>
        {activeScript?.kind === "draft" && job.status === "error" && <span>Saved draft · final refinement failed</span>}
        {activeScript?.kind === "draft" && job.status === "cancelled" && <span>Saved draft · refinement cancelled</span>}
        {active && transcriptVisible && <span>Live draft remains available while refinement runs.</span>}
      </div>

      {hasSavedLiveDraft && currentDraftLoad?.loading && (
        <div className="reader-draft-loading" role="status">Loading saved live draft…</div>
      )}
      {hasSavedLiveDraft && currentDraftLoad?.error && (
        <div className="note err" role="alert">
          Saved live draft could not be loaded: {currentDraftLoad.error}{" "}
          <button className="btn ghost sm" type="button"
                  onClick={() => setDraftTranscriptRetry((n) => n + 1)}>Retry</button>
        </div>
      )}

      {!!job.capture?.gaps?.length && (
        <div className="note err" role="alert" aria-label="Recording gaps">
          <strong>Some recording audio may be missing or overlapping:</strong>
          <ul>
            {job.capture.gaps.map((gap, index) => (
              <li key={`${gap.source_id || "source"}-${index}`}>{formatCaptureGap(gap)}</li>
            ))}
          </ul>
        </div>
      )}

      {active && !(job.origin === "live" && transcriptVisible) && (
        <div className="waiting">
          <span className="spinner" />
          <span>{job.stage_label}… {Math.round(job.progress * 100)}% complete.</span>
        </div>
      )}
      {job.status === "error" && (
        <div className="note err">
          {job.origin === "live" && transcriptVisible
            ? "The transcript could not be improved. Your live transcript is still here."
            : job.error || "This job failed."}
        </div>
      )}
      {job.status === "cancelled" && (
        <div className="note info">This job was cancelled.</div>
      )}
      {retryError && <div className="note err" role="alert">{retryError}</div>}
      {transcriptError && (
        <div className="note err" role="alert">
          {script ? `Could not refresh the transcript: ${transcriptError}. The last saved text is still shown.`
            : `Could not load the transcript: ${transcriptError}.`}{" "}
          <button className="btn ghost sm" type="button"
                  onClick={() => setTranscriptLoadRetry((n) => n + 1)}>
            Retry loading transcript
          </button>
        </div>
      )}
      {transcriptBusy && !transcriptVisible && (
        <div className="waiting" aria-label="Loading transcript">
          <span className="spinner" /><span>Loading transcript…</span>
        </div>
      )}
      {activeScript?.kind === "none" && !active && !transcriptError && (
        <div className="empty">No saved transcript yet.</div>
      )}
      {activeScript?.kind === "draft" && (
        <div className="note info" role="status">Showing the saved live draft. The final transcript is not available for this version.</div>
      )}

      {job.audio_deleted_at && <div className="note info" role="status">Audio deleted by your retention setting.</div>}
      {!job.audio_deleted_at && (job.status === "done"
        || (job.origin === "live" && transcriptVisible)
        || (activeScript?.kind === "draft" && job.retryable)) && (
        <div className="reader-player">
          <audio key={job.id} ref={player} controls preload="metadata"
                 src={api.audioUrl(job.id)} onTimeUpdate={onTimeUpdate} />
          {ribbonTurns.length > 0 && duration > 0 && (
            <div
              className="speaker-ribbon"
              role="slider"
              aria-label="Speaker timeline"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(playhead)}
              aria-valuetext={`${fmtDur(playhead)} of ${fmtDur(duration)}`}
              tabIndex={0}
              onClick={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                if (bounds.width) seekRibbon(((event.clientX - bounds.left) / bounds.width) * duration);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  seekRibbon(playhead + (event.key === "ArrowRight" ? 5 : -5));
                } else if (event.key === "Home") {
                  event.preventDefault();
                  seekRibbon(0);
                } else if (event.key === "End") {
                  event.preventDefault();
                  seekRibbon(duration);
                }
              }}
            >
              {ribbonTurns.map((turn) => (
                <span
                  key={turn.index}
                  className={`speaker-turn speaker-turn--${turn.speakerIndex % 4}`}
                  data-speaker={turn.speaker}
                  title={`${turn.speaker} · ${fmtDur(lines[turn.index].start)}`}
                  style={{ left: `${turn.left}%`, width: `${turn.width}%` }}
                />
              ))}
              <i className="speaker-playhead" style={{ left: `${Math.min(100, playhead / duration * 100)}%` }} />
            </div>
          )}
          {ribbonTurns.length > 0 && (
            <div className="reader-player-times"><span>{fmtDur(playhead)}</span><span>{fmtDur(duration)}</span></div>
          )}
        </div>
      )}

      {job.status === "done" && activeScript?.kind !== "draft" && (
        <SpeakerChips speakers={activeScript?.speakers ?? []} slots={speakerColorSlots.current} onRename={rename}
                      canReset={activeScript?.speaker_edits} onReset={() => void resetSpeakers()} />
      )}
      {speakerRenameError && <div className="note err" role="alert">{speakerRenameError}</div>}

      {((tab === "transcript" && (lines.length > 0 || hasTranscriptVersions)) || (tab === "brief" && job.status === "done" && !job.no_speech)) && (
        <div className="reader-body">
          <div className="reader-section-head">
            <h3>{tab === "brief" ? "Meeting Brief" : "Transcript"}</h3>
            {polishError && <span className="note err" role="alert">{polishError}</span>}
            {tab === "brief" && <div className="reader-actions" ref={setBriefActions} />}
            {tab === "transcript" && lines.length > 0 && (
              <div className="reader-actions">
                <div className="find-wrap">
                  <SearchIcon />
                  <input type="search" placeholder="Find in transcript" aria-label="Find in transcript" value={filter}
                         onChange={(e) => setFilter(e.target.value)} />
                </div>
                <button className="btn ghost sm" type="button" onClick={copyTranscript}>Copy transcript</button>
                {tab === "transcript" && job.status === "done" && (script?.kind === "diarized" || script?.kind === "plain") && (
                  <button className="btn ghost sm" type="button" disabled={polishing} onClick={() => void polish()}>
                    {polishing ? "Polishing…" : hasPolished ? "Polish again" : "Polish transcript"}
                  </button>
                )}
              </div>
            )}
            {polishing && <span role="status">Polishing… the original stays readable.</span>}
            {transcriptActionMessage && <span role="status">{transcriptActionMessage}</span>}
          </div>
          {tab === "transcript" && hasTranscriptVersions && (
            <div className="tabs transcript-version-toggle" aria-label="Transcript version">
              <button type="button" aria-pressed={shownVersion === "final"}
                      onClick={() => setTranscriptVersion("final")}>{hasPolished ? "Original" : "Final"}</button>
              {hasPolished && (
                <button type="button" aria-pressed={shownVersion === "polished"}
                        onClick={() => setTranscriptVersion("polished")}>Polished</button>
              )}
              {hasDraftVersion && (
                <button type="button" aria-pressed={shownVersion === "draft"}
                        onClick={() => setTranscriptVersion("draft")}>Live Draft</button>
              )}
            </div>
          )}
          {tab === "transcript" && lines.length > 0 && (
          <div className="script" ref={scriptBox}>
            {lines.map((line, i) => {
              const hit = !filter || (line.text || "").toLowerCase().includes(filter.toLowerCase());
              const seekToLine = () => {
                const audio = player.current;
                if (!audio) return;
                audio.currentTime = Math.max(0, line.start || 0);
                void audio.play().catch(() => {});
              };
              return (
                <div
                  key={i}
                  data-i={i}
                  className={`ln ${speakerClass(speakerColorSlots.current.get(line.speaker ?? ""))}${hit ? "" : " hidden"}${playing === i ? " on" : ""}`}
                  onClick={seekToLine}
                >
                  {/* The timestamp is the keyboard/VoiceOver seek control; a row-wide
                      role="button" hid the speaker picker inside it. */}
                  <button type="button" className="t"
                          aria-label={`Seek to ${fmtDur(line.start)} ${line.speaker ? `${line.speaker}: ` : ""}${line.text || ""}`}
                          onClick={(event) => { event.stopPropagation(); seekToLine(); }}>
                    {fmtDur(line.start)}
                  </button>
                  {line.speaker && (line.index !== undefined
                    ? <LineSpeaker speaker={line.speaker} speakers={activeScript?.speakers ?? []}
                                   onPick={(name) => void setLineSpeaker(line.index as number, name)} />
                    : <span className="who">{line.speaker}</span>)}
                  <span className="tx">
                    <Highlighted text={line.text || ""} needle={filter} />
                  </span>
                </div>
              );
            })}
          </div>
          )}

          {tab === "brief" && job.status === "done" && (
        // `fromList` is the polled copy (see the effect above) and so is
        // the one that actually carries a fresh `brief_generating` -- this
        // component's own `job` state only re-fetches when `status`
        // changes, which a brief generating in the background never does.
        <BriefTab key={`${job.id}-${transcriptRevision}`} jobId={job.id} job={fromList ?? job}
          onRefresh={onRefresh}
          defaultTemplate={briefTemplate ?? "protocol"} onTemplate={onBriefTemplate}
          focusPicker={openBrief} onManage={onManageTemplates} actionsHost={briefActions} />
      )}
        </div>
      )}

      {(job.log?.length || (job.cancellable && job.origin === "live" && active && transcriptVisible)) ? (
        <details className="log-details"
                 open={job.status === "error" && !(job.origin === "live" && transcriptVisible)}>
          <summary>Details</summary>
          {job.cancellable && job.origin === "live" && active && transcriptVisible && (
            <button className="btn ghost danger sm" onClick={cancel}>Cancel</button>
          )}
          {job.log && job.log.length > 0 && <pre className="log">{job.log.join("\n")}</pre>}
        </details>
      ) : null}
    </div>
  );
}
