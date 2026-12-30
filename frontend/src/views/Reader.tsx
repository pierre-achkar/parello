/** One job: playback, the transcript, speaker renaming and the downloads.
 *
 *  The transcript is fetched once per job and kept while the job polls, so a
 *  running job's progress can update without discarding the reader's state --
 *  the old UI had to compare data attributes on the DOM to achieve the same.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { api } from "../api";
import { ConfirmModal } from "../components/ui/ConfirmModal";
import { toast } from "../components/ui/Toast";
import { CheckIcon, ChevLeft } from "../icons";
import { nativeBridge } from "../dictation/nativeBridge";
import {
  dateAndTime, fmtDur, formatCaptureGap, isActive, jobDisplayTitle, provenanceLine, sentence,
} from "../format";
import type { CaptureGap, Job, Transcript, TranscriptLine } from "../types";
import { BriefTab, type MissingModel } from "./reader/BriefTab";
import { LineSpeaker } from "./reader/LineSpeaker";
import { MiniPlayer } from "./reader/MiniPlayer";
import { PolishBar } from "./reader/PolishBar";
import { SpeakerChips, speakerClass } from "./reader/SpeakerChips";
import { TranscriptTools } from "./reader/TranscriptTools";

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
  onOpenModels?: () => void;
  onManageTemplates?: () => void;
  onBack: () => void;
  onOpenJob?: (id: string) => void;
  onRefresh: () => void;
  speakerPackReady?: boolean;
  speakerPackMissing?: boolean;
  /** The local model that polishes transcripts and writes briefs. */
  polishModel?: string;
  /** Set while that model is not on this Mac. */
  missingModel?: MissingModel;
}

type ReaderTab = "transcript" | "brief";

/** A speaker change that asks first. `run` resolves to an error message, or "". */
interface Question { title: string; text: string; confirm: string; run: () => Promise<string>; busy?: boolean; error?: string }

const JOB_STATUS_ORDER: Record<Job["status"], number> = {
  queued: 0,
  running: 1,
  done: 2,
  error: 2,
  cancelled: 2,
  interrupted: 2,
};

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
    return job.stage === "diarizing" ? "Identifying speakers…" : "Writing the final transcript…";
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

/** Both sides were asked for, but macOS did not let system audio start. */
const systemNeverStarted = (gap: CaptureGap) =>
  gap.source_id === "system" && gap.reason === "source_failure" && gap.timestamp_s === 0;

function versionStatus(job: Job): string {
  if (job.status === "interrupted" || job.stage === "interrupted") return "Interrupted";
  if (isActive(job)) return "In progress";
  if (job.status === "done") return "Final";
  if (job.status === "cancelled") return "Cancelled";
  return "Failed";
}

function Highlighted({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <span className="hit">{text.slice(i, i + needle.length)}</span>
      {text.slice(i + needle.length)}
    </>
  );
}

const NO_SPEAKERS: string[] = [];
const matches = (line: TranscriptLine, needle: string) => (line.text || "").toLowerCase().includes(needle.toLowerCase());

/** One line. Memoized: playback changes the reader four times a second and a
 *  transcript can have thousands of lines. */
const Line = memo(function Line({ line, index, needle, playing, changed, speakers, slots, onSeek, onSpeaker }: {
  line: TranscriptLine;
  index: number;
  needle: string;
  playing: boolean;
  /** Polishing changed this line. */
  changed: boolean;
  speakers: string[];
  slots: ReadonlyMap<string, number>;
  onSeek: (time: number) => void;
  onSpeaker: (line: TranscriptLine, name: string, index: number) => void;
}) {
  const seek = () => onSeek(line.start || 0);
  return (
    <div
      data-i={index}
      className={`ln ${speakerClass(slots.get(line.speaker ?? ""))}${playing ? " is-playing" : ""}${needle && !matches(line, needle) ? " is-dim" : ""}${changed ? " is-polished" : ""}`}
      onClick={seek}
    >
      {/* The timestamp is the keyboard/VoiceOver seek control; a row-wide
          role="button" hid the speaker picker inside it. */}
      <button type="button" className="t" aria-label={`Seek to ${fmtDur(line.start)}`}
              onClick={(event) => { event.stopPropagation(); seek(); }}>
        {fmtDur(line.start)}
      </button>
      {line.speaker && (line.index !== undefined
        ? <LineSpeaker speaker={line.speaker} speakers={speakers} slots={slots}
                       onPick={(name) => onSpeaker(line, name, index)} />
        : <span className="who">{line.speaker}</span>)}
      <span className="tx"><Highlighted text={line.text || ""} needle={needle} /></span>
    </div>
  );
});

const POLISH_NEEDS_MODEL = "Polishing needs the local AI model. Download it in Settings › Models.";

export function Reader({ jobId, jobs, briefTemplate, onBriefTemplate, openBrief, onOpenModels, onManageTemplates, onBack, onOpenJob, onRefresh, speakerPackReady, speakerPackMissing, polishModel, missingModel }: Props) {
  const openId = useRef(jobId);
  openId.current = jobId;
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
  /** The version to show. Without a polished one, "polished" shows the final transcript. */
  const [transcriptVersion, setTranscriptVersion] = useState<"final" | "draft" | "polished">("polished");
  const [query, setQuery] = useState("");
  const [speakerFilter, setSpeakerFilter] = useState("");
  const [playing, setPlaying] = useState(-1);
  const [playhead, setPlayhead] = useState(0);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [tab, setTab] = useState<ReaderTab>(openBrief ? "brief" : "transcript");
  /** The recording whose template picker gets the focus once. */
  const [focusPicker, setFocusPicker] = useState(openBrief ? jobId : null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [speakerRenameError, setSpeakerRenameError] = useState("");
  const [transcriptRevision, setTranscriptRevision] = useState(0);
  const [polishedLoad, setPolishedLoad] = useState<{ jobId: string; transcript: Transcript } | null>(null);
  const [polishRevision, setPolishRevision] = useState(0);
  const [polishBusy, setPolishBusy] = useState(false);
  const [polishBar, setPolishBar] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [polishError, setPolishError] = useState("");
  const wasPolishing = useRef(false);
  const player = useRef<HTMLAudioElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const scriptBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTranscriptVersion("polished");
    setPlaying(-1);
    setPlayhead(0);
    setAudioPlaying(false);
    setSpeakerFilter("");
    setSpeakerRenameError("");
    setPolishBusy(false);
    setPolishBar(false);
    setPolishError("");
    setQuestion(null);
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
  // The server keeps the polished text back once the original lines no longer match it.
  const polishStale = polishedLoad?.jobId === jobId && polishedLoad.transcript.kind === "none"
    && (script?.kind === "diarized" || script?.kind === "plain");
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
  const speakers = useMemo(() =>
    [...new Set(lines.map((line) => line.speaker).filter((name): name is string => !!name))], [lines]);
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
    speakerColorSlots.current = speakerColors(speakerColorSlots.current, speakers);
    return speakerRibbonTurns(lines, duration, speakerColorSlots.current);
  }, [jobId, lines, speakers, duration]);

  const who = speakers.includes(speakerFilter) ? speakerFilter : "";
  const needle = query.trim();
  const visibleLines = useMemo(() => who ? lines.filter((line) => line.speaker === who) : lines, [lines, who]);
  const visibleText = useMemo(() => transcriptText(visibleLines), [visibleLines]);
  const hits = useMemo(() => needle ? visibleLines.filter((line) => matches(line, needle)).length : 0, [visibleLines, needle]);
  const polishedChange = useCallback((index: number) =>
    polishedScript?.lines[index]?.text !== script?.lines[index]?.text, [polishedScript, script]);

  const onTimeUpdate = useCallback(() => {
    const audio = player.current;
    if (!audio) return;
    setPlayhead(audio.currentTime);
    setPlaying(lineAt(lines, audio.currentTime));
  }, [lines]);

  const playAudio = useCallback(() => {
    player.current?.play().catch((reason: Error) => {
      // Pausing or seeking before playback has started rejects too.
      if (reason.name !== "AbortError") toast("The audio could not be played.", true);
    });
  }, []);
  const seekToLine = useCallback((time: number) => {
    if (!player.current) return;
    player.current.currentTime = Math.max(0, time);
    playAudio();
  }, [playAudio]);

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
  // revision so an open brief re-checks whether it is out of date. `saved` runs
  // with the new lines. Resolves to an error message, or "".
  const editSpeakers = useCallback(async (save: () => Promise<unknown>, saved?: () => void): Promise<string> => {
    setSpeakerRenameError("");
    try {
      await save();
      // Both together: the polished copy with old names would show the wrong lines under a filter.
      // If only that copy fails, the new revision fetches it again.
      const [fresh, freshPolished] = await Promise.all([
        api.transcript(jobId), hasPolished ? api.transcript(jobId, "polished").catch(() => null) : null]);
      if (openId.current === jobId) {   // another version may be open by now
        // At once, so a dialog that closes next gives the focus to a chip that is still there.
        flushSync(() => {
          saved?.();
          setSpeakerFilter((name) => fresh.lines.some((line) => line.speaker === name) ? name : "");
          setTranscriptLoad({ jobId, transcript: fresh, loading: false });
          if (freshPolished) setPolishedLoad({ jobId, transcript: freshPolished });
          setTranscriptRevision((revision) => revision + 1);
        });
      }
      onRefresh();
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : "Speaker names could not be saved.";
    }
  }, [jobId, onRefresh, hasPolished]);

  const showSpeakerError = useCallback((message: string) => {
    if (openId.current === jobId) setSpeakerRenameError(message);
  }, [jobId]);

  function rename(from: string, to: string) {
    const name = to.split(/\s+/).filter(Boolean).join(" ");   // the server's cleaned name
    if (name === from) return;
    const merge = (activeScript?.speakers ?? []).includes(name);
    const save = () => editSpeakers(() => api.renameSpeakers(jobId, { [from]: name }, merge), () => {
      const slot = speakerColorSlots.current.get(from);
      if (!merge && slot !== undefined) speakerColorSlots.current.set(name, slot);
      setSpeakerFilter((current) => current === from ? name : current);
      toast(merge ? `Merged ${from} into ${name}` : `Renamed to ${name} everywhere`);
    });
    if (!merge) { void save().then(showSpeakerError); return; }
    setQuestion({ title: `Merge ${from} into ${name}?`, confirm: "Merge", run: save,
      text: "Their lines will be combined. You can undo this with Reset speakers." });
  }

  const setLineSpeaker = useCallback(async (line: TranscriptLine, name: string, index: number) => {
    showSpeakerError(await editSpeakers(() => api.setLineSpeaker(jobId, line.index as number, name)));
    if (openId.current !== jobId) return;
    const rows = [...(page.current?.querySelectorAll<HTMLElement>(".script .ln") ?? [])];
    const distance = (row: HTMLElement) => Math.abs(Number(row.dataset.i) - index);
    // The line may have left the speaker filter, and the focus with it.
    if (document.activeElement !== document.body || rows.some((row) => distance(row) === 0)) return;
    const nearest = rows.sort((a, b) => distance(a) - distance(b))[0];
    nearest?.querySelector<HTMLElement>("button.who")?.focus();
  }, [jobId, editSpeakers, showSpeakerError]);

  const resetSpeakers = () => setQuestion({ title: "Reset speakers?", confirm: "Reset",
    text: "Reset all speaker names and changes to what Parello first detected?",
    run: () => editSpeakers(() => api.resetSpeakers(jobId), () => { speakerColorSlots.current = new Map(); }) });

  async function answer(asked: Question) {
    setQuestion({ ...asked, busy: true, error: undefined });
    const error = await asked.run();
    if (openId.current !== jobId) return;
    showQuestion(error ? { ...asked, error } : null);
  }

  function showQuestion(next: Question | null) {
    flushSync(() => setQuestion(next));
    // The chip or Reset button that asked may be gone; keyboard users stay in the row.
    if (document.activeElement === document.body) page.current?.querySelector<HTMLElement>(".spk .who")?.focus();
  }

  async function cancel() {
    await api.cancelJob(jobId).catch((err: Error) => toast(err.message, true));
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
      const transcript = await api.polishTranscript(jobId);
      if (openId.current !== jobId) return;
      setPolishedLoad({ jobId, transcript });
      setTranscriptVersion("polished");
      setPolishBar(true);
    } catch (err) {
      if (openId.current === jobId) setPolishError(err instanceof Error ? err.message : "The transcript could not be polished.");
    } finally {
      if (openId.current === jobId) setPolishBusy(false);
      onRefresh();
    }
  }

  async function undoPolish() {
    setPolishError("");
    try {
      await api.undoPolish(jobId);
      if (openId.current !== jobId) return;
      setPolishedLoad(null);
      setPolishBar(false);
    } catch (err) {
      if (openId.current === jobId) setPolishError(err instanceof Error ? err.message : "Could not remove the polished version.");
    } finally {
      onRefresh();
    }
  }

  async function openTranscriptInFinder() {
    try {
      await nativeBridge.openOutputFolder(jobId);
      toast("Shown in Finder");
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "The transcription folder could not be opened in Finder.", true);
    }
  }

  if (!job) {
    return (
      <div className="col wide">
        {jobError ? (
          <div className="note err" role="alert">
            <p>This recording could not be opened: {jobError}</p>
            <button className="btn ghost sm" type="button" onClick={() => setJobLoadRetry((n) => n + 1)}>
              Try again
            </button>
            <button className="btn ghost sm" type="button" onClick={onBack}>Back to history</button>
          </div>
        ) : <div className="empty">Loading meeting…</div>}
      </div>
    );
  }

  const active = isActive(job);
  const provenance = provenanceLine(job);
  const gaps = job.capture?.gaps ?? [];
  const transcriptVisible = lines.length > 0;
  const versionIndex = versions.findIndex((version) => version.id === jobId);
  const versionNumber = versionIndex >= 0 ? versionIndex + 1 : 1;
  const hasBrief = job.outputs.some((f) => f.name.endsWith(".brief.json") || f.name.endsWith(".brief.md"));
  const retryInProgress = jobs.some((candidate) => candidate.retry_of === job.id && isActive(candidate));
  const canTranscribeAgain = job.retryable && job.status === "done" && !job.speaker_labels_failed;
  const canAddSpeakers = speakerPackReady && job.retryable && job.status === "done" && !job.no_speech && job.mode === "transcribe";
  const versionSwitch = tab === "transcript" && hasTranscriptVersions;
  // The state row is left out when it would only say "Final".
  const showState = versionSwitch || job.status !== "done" || job.stage === "interrupted"
    || (tab === "transcript" && (activeScript?.kind === "draft" || activeScript?.kind === "live"));

  return (
    <div className="col wide" data-reader ref={page}>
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
            {retrying || retryInProgress ? "New version in progress…" : "Try again"}
          </button>
        )}
      </div>

      {job.status === "done" && job.no_speech && (
        <div className="note" role="status">No speech was detected in this recording. The audio is saved.</div>
      )}
      {gaps.some(systemNeverStarted) && (
        <div className="note" role="status">Only your microphone was recorded. macOS hadn’t allowed Parello to record system audio.</div>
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
        <div className="note">
          <span role="status">Your transcript is ready. Download speaker labels in Settings › Models to add them to this recording.</span>{" "}
          {onOpenModels && <button className="btn ghost sm" type="button" onClick={onOpenModels}>Open Models</button>}
        </div>
      )}

      {(lines.length > 0 || canTranscribeAgain || canAddSpeakers) && (
        <div className="reader-toolbar" role="group" aria-label="Transcript tools">
          {job.status === "done" && (
            <div className="tabs" aria-label="Reader section">
              <button type="button" aria-pressed={tab === "transcript"}
                      onClick={() => setTab("transcript")}>Transcript</button>
              <button type="button" aria-pressed={tab === "brief"}
                      onClick={() => setTab("brief")}>Brief</button>
            </div>
          )}
          <span className="grow" />
          {tab === "transcript" && canTranscribeAgain && (
            <button className="btn ghost sm" type="button" onClick={() => void retryRefinement()}
                    disabled={retrying || retryInProgress}>
              {retrying || retryInProgress ? "New version in progress…" : "Transcribe again"}
            </button>
          )}
          {tab === "transcript" && canAddSpeakers && (
            <button className="btn ghost sm" type="button" disabled={retrying || retryInProgress}
              onClick={() => void retryRefinement(undefined, true)}>
              Add speaker labels
            </button>
          )}
          {job.status === "done" && (
            <button className="btn ghost sm" type="button"
                    onClick={() => void openTranscriptInFinder()}>
              Open in Finder
            </button>
          )}
        </div>
      )}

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
                Version {index + 1} · {versionStatus(version)} · {dateAndTime((version.created_at || 0) * 1000)}
              </option>
            ))}
          </select>
        </label>
      )}

      {jobLoadFailure?.jobId === jobId && (
        <div className="note err" role="alert">
          This recording could not be updated: {jobLoadFailure.message}{" "}
          <button className="btn ghost sm" type="button" onClick={() => setJobLoadRetry((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {showState && (
        <div className="reader-state" role={active && transcriptVisible ? "status" : undefined}
             aria-label="Transcript state">
          {!versionSwitch && <strong>{transcriptState(job, activeScript)}</strong>}
          {active && transcriptVisible && <span>This is the live draft. The final transcript is being written.</span>}
          {versionSwitch && (
            <div className="tabs" aria-label="Transcript version">
              <button type="button" aria-pressed={shownVersion === "final"}
                      onClick={() => setTranscriptVersion("final")}>{hasPolished ? "Original" : "Final"}</button>
              {hasPolished && (
                <button type="button" aria-pressed={shownVersion === "polished"}
                        onClick={() => { setTranscriptVersion("polished"); setPolishBar(true); }}>Polished</button>
              )}
              {hasDraftVersion && (
                <button type="button" aria-pressed={shownVersion === "draft"}
                        onClick={() => setTranscriptVersion("draft")}>Live draft</button>
              )}
            </div>
          )}
        </div>
      )}

      {hasSavedLiveDraft && currentDraftLoad?.loading && (
        <div className="reader-draft-loading" role="status">Loading saved live draft…</div>
      )}
      {hasSavedLiveDraft && currentDraftLoad?.error && (
        <div className="note err" role="alert">
          Saved live draft could not be loaded: {currentDraftLoad.error}{" "}
          <button className="btn ghost sm" type="button"
                  onClick={() => setDraftTranscriptRetry((n) => n + 1)}>Try again</button>
        </div>
      )}

      {!gaps.every(systemNeverStarted) && (
        <div className="note warn" role="alert" aria-label="Recording gaps">
          <strong>Part of the audio may be missing:</strong>
          <ul>
            {gaps.filter((gap) => !systemNeverStarted(gap)).map((gap, index) => (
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
          {sentence(job.error || "The transcription did not finish")}{job.origin === "live" && transcriptVisible && " Your live draft is still here."}
        </div>
      )}
      {job.status === "cancelled" && (
        <div className="note info">
          This transcription was cancelled.{job.origin === "live" && transcriptVisible && " Your live draft is still here."}
        </div>
      )}
      {retryError && <div className="note err" role="alert">{retryError}</div>}
      {transcriptError && (
        <div className="note err" role="alert">
          {script ? `Could not refresh the transcript: ${sentence(transcriptError)} The last saved text is still shown.`
            : `Could not load the transcript: ${sentence(transcriptError)}`}{" "}
          <button className="btn ghost sm" type="button"
                  onClick={() => setTranscriptLoadRetry((n) => n + 1)}>
            Try again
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
      {/* Not beside the notes above that name the draft, and not where Final is one click away. */}
      {activeScript?.kind === "draft" && shownVersion !== "draft" && !active
        && job.status !== "error" && job.status !== "cancelled" && (
        <div className="note info" role="status">This is the live draft. There is no final transcript for this version.</div>
      )}

      {job.audio_deleted_at && <div className="note info" role="status">Audio deleted by your retention setting.</div>}
      {!job.audio_deleted_at && (job.status === "done"
        || (job.origin === "live" && transcriptVisible)
        || (activeScript?.kind === "draft" && job.retryable)) && (
        <div className="reader-player">
          <audio key={job.id} ref={player} preload="metadata" src={api.audioUrl(job.id)} onTimeUpdate={onTimeUpdate}
                 onPlay={() => setAudioPlaying(true)} onPause={() => setAudioPlaying(false)} />
          <MiniPlayer audio duration={duration} playhead={playhead} playing={audioPlaying}
                      onToggle={() => { if (player.current?.paused) playAudio(); else player.current?.pause(); }}
                      hint={playhead === 0 && !audioPlaying && transcriptVisible && tab === "transcript" ? "Click a time to jump there" : ""} />
          {duration > 0 && (
            <div
              className="speaker-ribbon"
              role="slider"
              aria-label={ribbonTurns.length > 0 ? "Speaker timeline" : "Playback position"}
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
          {duration > 0 && (
            <div className="reader-player-times"><span>{fmtDur(0)}</span><span>{fmtDur(duration)}</span></div>
          )}
        </div>
      )}

      {job.status === "done" && activeScript?.kind !== "draft" && (
        <SpeakerChips key={jobId} speakers={activeScript?.speakers ?? []} slots={speakerColorSlots.current} onRename={rename}
                      canReset={activeScript?.speaker_edits} onReset={resetSpeakers} />
      )}
      {question && (
        <ConfirmModal open title={question.title} confirmLabel={question.confirm} busy={question.busy} error={question.error}
                      onCancel={() => { if (!question.busy) showQuestion(null); }} onConfirm={() => void answer(question)}>
          {question.text}
        </ConfirmModal>
      )}
      {speakerRenameError && <div className="note err" role="alert">{speakerRenameError}</div>}

      {((tab === "transcript" && (lines.length > 0 || hasTranscriptVersions)) || (tab === "brief" && job.status === "done" && !job.no_speech)) && (
        <div className="reader-body">
          {tab === "transcript" && <div className="reader-section-head rt-head">
            <h3>Transcript</h3>
            {lines.length > 0 && (
              <TranscriptTools query={query} onQuery={setQuery} speakers={speakers} slots={speakerColorSlots.current}
                               who={who} onWho={setSpeakerFilter} text={visibleText}
                               polish={job.status === "done" && (script?.kind === "diarized" || script?.kind === "plain")
                                 ? { busy: polishing, done: hasPolished, run: () => void polish(),
                                     blocked: missingModel ? POLISH_NEEDS_MODEL : undefined } : undefined} />
            )}
          </div>}
          {tab === "transcript" && who && (
            <div className="rt-filter-note">
              Showing only
              <span className={`rt-chip ${speakerClass(speakerColorSlots.current.get(who))}`}>
                <span className="dot" aria-hidden="true" />{who}
              </span>
              <button className="rt-clear" type="button" onClick={() => setSpeakerFilter("")}>Show all</button>
            </div>
          )}
          {polishError && <div className="note err" role="alert">{polishError}</div>}
          {tab === "transcript" && polishStale && !polishing && (
            <div className="note warn" role="status">The transcript changed after it was polished. Polish it again to update.</div>
          )}
          {tab === "transcript" && (polishing || (polishBar && hasPolished && shownVersion !== "draft")) && (
            <PolishBar busy={polishing} model={polishModel} original={shownVersion === "final"}
                       changed={polishedScript?.lines.filter((_line, index) => polishedChange(index)).length ?? 0}
                       onToggle={() => setTranscriptVersion(shownVersion === "final" ? "polished" : "final")}
                       onUndo={() => void undoPolish()} />
          )}
          {tab === "transcript" && needle && lines.length > 0 && (
            <div className="rt-filter-note" role="status">
              {hits === 0 ? "No lines match" : hits === 1 ? "1 line matches" : `${hits} lines match`} “{needle}”
            </div>
          )}
          {tab === "transcript" && lines.length > 0 && (
          <div className="script" ref={scriptBox}>
            {lines.map((line, i) => (!who || line.speaker === who) && (
              <Line key={i} line={line} index={i} needle={needle} playing={playing === i}
                    changed={polishBar && shownVersion === "polished" && polishedChange(i)}
                    speakers={activeScript?.speakers ?? NO_SPEAKERS} slots={speakerColorSlots.current}
                    onSeek={seekToLine} onSpeaker={setLineSpeaker} />
            ))}
          </div>
          )}

          {tab === "brief" && job.status === "done" && (
        // `fromList` is the polled copy (see the effect above) and so is
        // the one that actually carries a fresh `brief_generating` -- this
        // component's own `job` state only re-fetches when `status`
        // changes, which a brief generating in the background never does.
        <BriefTab key={`${job.id}-${transcriptRevision}`} job={fromList ?? job}
          onRefresh={onRefresh} speakerSlots={speakerColorSlots.current} model={polishModel} missingModel={missingModel}
          defaultTemplate={briefTemplate ?? "protocol"} onTemplate={onBriefTemplate}
          focusPicker={focusPicker === jobId} onPickerFocused={() => setFocusPicker(null)}
          onManage={onManageTemplates} onOpenModels={onOpenModels} />
      )}
        </div>
      )}

      <details className="log-details"
               open={job.status === "error" && !(job.origin === "live" && transcriptVisible)}>
        <summary>Details</summary>
        <div className="provenance">
          Version {versionNumber} · {job.id} · {provenance || `Source: ${job.filename}`}
        </div>
        {job.cancellable && job.origin === "live" && active && transcriptVisible && (
          <button className="btn ghost danger sm" onClick={cancel}>Cancel</button>
        )}
        {job.log && job.log.length > 0 && <pre className="log">{job.log.join("\n")}</pre>}
      </details>
    </div>
  );
}
