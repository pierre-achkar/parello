import { useEffect, useState } from "react";

import { api } from "../api";
import { fmtDur, fmtHours, jobDisplayTitle, latestPerRecording } from "../format";
import { useDictationHistory } from "../hooks/useDictationHistory";
import { ChartIcon, ChevRight, ClockIcon, MicIcon, UploadIcon, WaveformIcon } from "../icons";
import type { Insights, Job } from "../types";

interface Props {
  jobs: Job[];
  jobsLoading: boolean;
  jobsError: string | null;
  setupStatus?: string;
  setupLabel?: string;
  speechFraction?: number | null;
  onFinishSetup: () => void;
  onOpenJob: (id: string) => void;
  onOpenDictation: () => void;
  onRetryJobs: () => void;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const calendarDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function greeting(hour: number) {
  return hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

export function Home({
  jobs, jobsLoading, jobsError, setupStatus, setupLabel = "Finish speech setup", speechFraction,
  onFinishSetup, onOpenJob, onOpenDictation, onRetryJobs,
}: Props) {
  const history = useDictationHistory();
  const [week, setWeek] = useState<Insights["week"] | null>(null);
  const [insightsError, setInsightsError] = useState("");
  const [insightsTry, setInsightsTry] = useState(0);
  const finishedCount = jobs.filter((job) => job.status === "done").length;
  const newestDictation = history.items[0]?.id;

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
      open: () => onOpenJob(job.id),
    })),
    ...history.items.slice(0, 10).map((item) => ({
      id: `dictation-${item.id}`,
      title: (item.final_text || item.raw_text || "Untitled dictation").replace(/\s+/g, " "),
      kind: "Dictation",
      detail: "",
      Icon: MicIcon,
      timestamp: Date.parse(item.created_at) || 0,
      open: onOpenDictation,
    })),
  ].sort((a, b) => b.timestamp - a.timestamp).slice(0, 10);

  const now = new Date();
  const today = new Date(now).setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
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
      <h1>{greeting(now.getHours())}</h1>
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
          </div>
          <button type="button" onClick={onFinishSetup}>{setupLabel}</button>
        </div>
      )}

      <section aria-labelledby="home-recent-title">
        <h2 id="home-recent-title" className="home-section-title">Recent activity</h2>
        {jobsError && <div className="home-error" role="alert"><span>{jobsError}</span><button type="button" onClick={onRetryJobs}>Try again</button></div>}
        {history.error && <p className="home-note" role="status">{history.error}</p>}
        {loading && !activity.length && <p className="home-note" role="status" aria-label="Loading recent activity">Loading recent activity…</p>}
        {!loading && !jobsError && !history.error && !activity.length && <p className="home-note">No recent activity yet.</p>}
        {[...groups].map(([date, items]) => (
          <div key={date} role="group" aria-labelledby={`home-day-${date}`} className="home-day">
            <h3 id={`home-day-${date}`}>{date === today ? "Today" : date === yesterday.getTime() ? "Yesterday" : date ? calendarDate.format(date) : "Date unknown"}</h3>
            <ul className="home-resume">
              {items.map(({ id, title, kind, detail, Icon, timestamp, open }) => (
                <li key={id}>
                  <button type="button" className="home-resume-row" onClick={open}>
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
    </div>
  );
}
