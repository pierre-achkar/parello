import { MeetingActions } from "../components/MeetingActions";
import { LivePanel } from "../components/LivePanel";
import { History, InProgress } from "./History";
import type { LiveState } from "../hooks/useLiveSession";
import type { QuietWarning } from "../hooks/useQuietStop";
import type { Capabilities, Job, MeetingAudioSource, Settings } from "../types";

interface Props {
  jobs: Job[];
  jobsLoading: boolean;
  jobsError: string | null;
  capabilities: Capabilities | null;
  settings: Settings | null;
  recording: boolean;
  live: LiveState;
  onStop: () => void;
  reminder?: boolean;
  quiet?: QuietWarning | null;
  onKeep?: () => void;
  onDismissReminder?: () => void;
  recordingNotice?: string | null;
  speechModel?: string;
  onOpenJob: (id: string) => void;
  onRefreshJobs: () => Promise<Job[]>;
  onRetryJobs: () => void;
  onRecord: (sources: MeetingAudioSource[]) => void;
  onOpenSettings: () => void;
  onSettingsChange?: (settings: Settings) => void;
}

export function Meetings({
  jobs, jobsLoading, jobsError, capabilities, settings, recording, recordingNotice,
  live, onStop, reminder, onDismissReminder, quiet, onKeep, onOpenJob, onRefreshJobs, onRetryJobs, onRecord, onOpenSettings,
  onSettingsChange, speechModel,
}: Props) {
  if (recording) {
    return (
      <div className="meetings-page meetings-page--recording">
        <LivePanel live={live} speakerish={!!settings && settings.mode !== "transcribe"
          && capabilities?.diarization_available === true} onStop={onStop} variant="page"
          reminder={reminder} onDismissReminder={onDismissReminder} quiet={quiet} onKeep={onKeep} />
      </div>
    );
  }

  return (
    <div className="meetings-page">
      <header className="meetings-header">
        <h1>Transcribe</h1>
        <p>Recordings and imported audio on this device.</p>
      </header>
      <InProgress jobs={jobs} onOpen={onOpenJob} onRefresh={onRefreshJobs} />
      <section className="tsection" aria-labelledby="new-transcript">
        <div className="tsection__head"><h2 id="new-transcript">New transcript</h2></div>
        <MeetingActions
          caps={capabilities}
          settings={settings}
          recording={recording}
          notice={recordingNotice}
          speechModel={speechModel}
          onRecord={onRecord}
          onUploaded={() => { void onRefreshJobs(); }}
          onOpenSettings={onOpenSettings}
          onSettingsChange={onSettingsChange}
        />
      </section>
      <History jobs={jobs} loading={jobsLoading} error={jobsError} onRetryJobs={onRetryJobs}
        onOpen={onOpenJob} onRefresh={onRefreshJobs} />
    </div>
  );
}
