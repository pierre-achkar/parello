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
  onOpenJob: (id: string) => void;
  onRefreshJobs: () => Promise<Job[]>;
  onRetryJobs: () => void;
  onRecord: (sources: MeetingAudioSource[]) => void;
  onOpenSettings: () => void;
  onFinishSetup: () => void;
  onOpenSystemSettings: () => void;
  onSettingsChange?: (settings: Settings) => void;
  speechProgress?: string;
}

export function Meetings({
  jobs, jobsLoading, jobsError, capabilities, settings, recording, recordingNotice,
  live, onStop, onPause, onResume, microphoneDenied, reminder, onDismissReminder, quiet, onKeep, onOpenJob, onRefreshJobs, onRetryJobs, onRecord, onOpenSettings, onFinishSetup, onOpenSystemSettings,
  onSettingsChange, speechProgress,
}: Props) {
  return (
    <div className="meetings-page">
      <div className="tsection tr-new">
        <MeetingActions
          caps={capabilities}
          settings={settings}
          jobs={jobs}
          recording={recording}
          liveCard={recording && (
            <LivePanel live={live} onStop={onStop} onPause={onPause} onResume={onResume} variant="page"
              reminder={reminder} onDismissReminder={onDismissReminder} quiet={quiet} onKeep={onKeep} />
          )}
          microphoneDenied={microphoneDenied}
          notice={recordingNotice}
          onRecord={onRecord}
          onUploaded={() => { void onRefreshJobs(); }}
          onOpenSettings={onOpenSettings}
          onFinishSetup={onFinishSetup}
          onOpenSystemSettings={onOpenSystemSettings}
          onSettingsChange={onSettingsChange}
          speechProgress={speechProgress}
        />
      </div>
      <History jobs={jobs} loading={jobsLoading} error={jobsError} onRetryJobs={onRetryJobs}
        onOpen={onOpenJob} onRefresh={onRefreshJobs} />
    </div>
  );
}
