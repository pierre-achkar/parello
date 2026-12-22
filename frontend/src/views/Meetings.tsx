import { MeetingActions } from "../components/MeetingActions";
import { LivePanel } from "../components/LivePanel";
import { History } from "./History";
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
  onPause: () => void;
  onResume: () => void;
  microphoneDenied?: boolean;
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
  onOpenSystemSettings: () => void;
  onSettingsChange?: (settings: Settings) => void;
}

export function Meetings({
  jobs, jobsLoading, jobsError, capabilities, settings, recording, recordingNotice,
  live, onStop, onPause, onResume, microphoneDenied, reminder, onDismissReminder, quiet, onKeep, onOpenJob, onRefreshJobs, onRetryJobs, onRecord, onOpenSettings, onOpenSystemSettings,
  onSettingsChange, speechModel,
}: Props) {
  return (
    <div className="meetings-page">
      <div className="list-head">
        <div>
          <h1>Transcribe</h1>
          <p className="list-lede">Record a meeting or drop in a file. Everything stays on this Mac.</p>
        </div>
      </div>
      <section aria-label="New transcript" className="tsection tr-new">
        <MeetingActions
          caps={capabilities}
          settings={settings}
          jobs={jobs}
          recording={recording}
          liveCard={recording && (
            <LivePanel live={live} onStop={onStop} onPause={onPause} onResume={onResume} variant="page"
              reminder={reminder} onDismissReminder={onDismissReminder} quiet={quiet} onKeep={onKeep} />
          )}
          recordingSources={Object.keys(live.sourceLabels)}
          microphoneDenied={microphoneDenied}
          notice={recordingNotice}
          speechModel={speechModel}
          onRecord={onRecord}
          onUploaded={() => { void onRefreshJobs(); }}
          onOpenSettings={onOpenSettings}
          onOpenSystemSettings={onOpenSystemSettings}
          onSettingsChange={onSettingsChange}
        />
      </section>
      <History jobs={jobs} loading={jobsLoading} error={jobsError} onRetryJobs={onRetryJobs}
        onOpen={onOpenJob} onRefresh={onRefreshJobs} />
    </div>
  );
}
