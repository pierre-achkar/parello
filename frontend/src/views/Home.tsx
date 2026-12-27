import { useEffect, useRef, useState } from "react";

import { api } from "../api";
import { CopyButton, DictationSheet } from "../components/DictationSheet";
import { useHiddenIds } from "../components/ui/Toast";
import { dayLabel, fmtDur, fmtHours, jobDisplayTitle, latestPerRecording, recency } from "../format";
import { useDictationHistory } from "../hooks/useDictationHistory";
import { ChartIcon, ChevRight, ClockIcon, MicIcon, UploadIcon, WaveformIcon } from "../icons";
import type { Insights, Job } from "../types";

interface Props {
  name?: string;
  jobs: Job[];
  jobsLoading: boolean;
  jobsError: string | null;
  setupStatus?: string;
  setupLabel?: string;
  setupNote?: string;
  speechFraction?: number | null;
  onFinishSetup: () => void;
  /** Given while the setup card is an offer the user may put away. */
  onDismissSetup?: () => void;
  onOpenJob: (id: string) => void;
  onOpenDictation: () => void;
  onRetryJobs: () => void;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function greeting(hour: number, name: string) {
  const part = hour >= 5 && hour < 12 ? "Good morning" : hour >= 12 && hour < 18 ? "Good afternoon" : "Good evening";
  return name ? `${part}, ${name}!` : `${part}!`;
}

export function Home({
  name = "", jobs, jobsLoading, jobsError, setupStatus, setupLabel = "Finish speech setup", setupNote, speechFraction,
  onFinishSetup, onDismissSetup, onOpenJob, onOpenDictation, onRetryJobs,
}: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const history = useDictationHistory();
  const hidden = useHiddenIds();
  const dictations = history.items.filter((item) => !hidden.has(`dictation:${item.id}`));
  const [sheetID, setSheetID] = useState<string | null>(null);
  const [week, setWeek] = useState<Insights["week"] | null>(null);
  const [insightsError, setInsightsError] = useState("");
  const [insightsTry, setInsightsTry] = useState(0);
  const finishedCount = jobs.filter((job) => job.status === "done").length;
  const newestDictation = dictations[0]?.id;

  useEffect(() => {
    let active = true;
    setInsightsError("");
    api.insights()
      .then((data) => { if (active) setWeek(data.week); })
      .catch(() => { if (active) setInsightsError("Weekly stats couldn’t load."); });
    return () => { active = false; };
  }, [finishedCount, newestDictation, insightsTry]);

  const activity = [
    ...latestPerRecording(jobs).filter(({ job }) => job.status === "done").slice(0, 10).map(({ job }) => ({
      id: `job-${job.id}`,
      title: jobDisplayTitle(job),
      kind: job.origin === "live" ? "Live recording" : "Imported audio",
      detail: job.duration == null ? "" : fmtDur(job.duration),
      Icon: job.origin === "live" ? WaveformIcon : UploadIcon,
      timestamp: (job.created_at || 0) * 1000,
      popup: undefined,
      open: () => onOpenJob(job.id),
    })),
    ...dictations.slice(0, 10).map((item) => ({
      id: `dictation-${item.id}`,
      title: (item.final_text || item.raw_text || "Untitled dictation").replace(/\s+/g, " "),
      kind: "Dictation",
      detail: "",
      Icon: MicIcon,
      timestamp: Date.parse(item.created_at) || 0,
      popup: "dialog" as const,
      open: () => setSheetID(item.id),
    })),
  ].sort((a, b) => b.timestamp - a.timestamp).slice(0, 10);

  const now = new Date();
  const groups = new Map<number, typeof activity>();
  for (const item of activity) {
    const date = item.timestamp ? new Date(item.timestamp).setHours(0, 0, 0, 0) : 0;
    const group = groups.get(date);
    if (group) group.push(item);
    else groups.set(date, [item]);
  }
  const loading = jobsLoading || history.loading;

  return (
    <div className="home-page">
      <h1 ref={heading} tabIndex={-1}>{greeting(now.getHours(), name)}</h1>
      <section className="home-week" aria-labelledby="home-week-title">
        <h2 id="home-week-title" className="home-section-title">This week</h2>
        {insightsError ? (
          <div className="home-error" role="alert">
            <span>{insightsError}</span>
            <button type="button" onClick={() => setInsightsTry((n) => n + 1)}>Try again</button>
          </div>
        ) : !week ? <p className="home-note" role="status">Loading weekly stats…</p> : (
          <dl className="home-stats">
            <div><dt><MicIcon size={16} />Words dictated</dt><dd>{week.dictation_words.toLocaleString()}</dd></div>
            <div><dt><ChartIcon size={16} />Speaking speed</dt><dd>{week.wpm == null ? "—" : `${week.wpm} wpm`}</dd></div>
            <div><dt><ClockIcon size={16} />Transcribed</dt><dd>{fmtHours(week.transcribed_hours)}</dd></div>
          </dl>
        )}
      </section>

      {setupStatus && (
        <div className="home-setup">
          <div role="status">
            {setupStatus}
            {speechFraction != null && <progress className="ob-bar" aria-label="Downloading Parakeet" max={1} value={speechFraction} />}
            {setupNote && <div className="list-sub">{setupNote}</div>}
          </div>
          <div className="home-setup__actions">
            <button type="button" onClick={onFinishSetup}>{setupLabel}</button>
            {onDismissSetup && (
              <button type="button" className="list-btn is-plain" onClick={() => {
                // The card goes away; keep the focus on the page.
                heading.current?.focus();
                onDismissSetup();
              }}>Not now</button>
            )}
          </div>
        </div>
      )}

      <section aria-labelledby="home-recent-title">
        <h2 id="home-recent-title" className="home-section-title">Recent activity</h2>
        {jobsError && <div className="home-error" role="alert"><span>{jobsError}</span><button type="button" onClick={onRetryJobs}>Try again</button></div>}
        {history.error && <p className="home-note" role="status">{history.error}</p>}
        {loading && !activity.length && <p className="home-note" role="status" aria-label="Loading recent activity">Loading recent activity…</p>}
        {!loading && !jobsError && !history.error && !activity.length && <p className="home-note">No recent activity yet.</p>}
        {[...groups].map(([date, items]) => (
          <div key={date} role="group" aria-labelledby={`home-day-${date}`} className={`home-day home-day--${recency(date)}`}>
            <h3 id={`home-day-${date}`}>{date ? dayLabel(date) : "Date unknown"}</h3>
            <ul className="home-resume">
              {items.map(({ id, title, kind, detail, Icon, timestamp, popup, open }) => (
                <li key={id}>
                  <button type="button" className="home-resume-row" aria-haspopup={popup} onClick={open}>
                    <Icon size={18} />
                    <span className="home-resume-copy">
                      <span className="home-resume-title">{title}</span>
                      <span className="home-resume-detail">{kind}{detail && ` · ${detail}`}</span>
                    </span>
                    {timestamp !== 0 && <span className="home-resume-time">{clock.format(timestamp)}</span>}
                    <ChevRight />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <DictationSheet
        item={dictations.find((item) => item.id === sheetID) ?? null}
        onClose={() => setSheetID(null)}
        footer={(_view, text) => (
          <>
            <button type="button" className="list-btn is-plain" onClick={onOpenDictation}>Open in Dictation history</button>
            <CopyButton key={text} text={text} />
          </>
        )}
      />
    </div>
  );
}
