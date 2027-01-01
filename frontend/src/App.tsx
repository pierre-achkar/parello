/** The shell: loads local state once, owns the live session, and switches views. */

import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";
import { KEEP_RUNNING } from "./models/preparationState";
import { BackgroundStatus } from "./components/BackgroundStatus";
import { InterruptedRecordings } from "./components/InterruptedRecordings";
import { LiveReturn } from "./components/LiveReturn";
import { LivePanel } from "./components/LivePanel";
import { SettingsModal, type SectionKey } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { toast, Toasts } from "./components/ui/Toast";
import { nativeBridge } from "./dictation/nativeBridge";
import type { DictationPreferences, NativeWorkspaceSnapshot } from "./dictation/types";
import { isActive, liveRecordingBlockReason } from "./format";
import { useJobs } from "./hooks/useJobs";
import { useFlowBarMeeting } from "./hooks/useFlowBarMeeting";
import { useLiveSession } from "./hooks/useLiveSession";
import { useQuietStop } from "./hooks/useQuietStop";
import { useAppearance } from "./hooks/useAppearance";
import { useRecheck } from "./hooks/useRecheck";
import { useRoute, type View } from "./hooks/useRoute";
import { useLocalAiSetup } from "./hooks/useLocalAiSetup";
import { useSpeechSetup } from "./hooks/useSpeechSetup";
import { setParrotQuiet } from "./parrotSound";
import { Dictionary } from "./views/Dictionary";
import { Dictation } from "./views/Dictation";
import { DictationSetup, SpeechSetupScreen } from "./views/Setup";
import { Home } from "./views/Home";
import { Meetings } from "./views/Meetings";
import { Reader } from "./views/Reader";
import { pickBriefTemplate } from "./views/reader/BriefTab";
import { Snippets } from "./views/Snippets";
import { Templates } from "./views/Templates";
import { Onboarding } from "./views/Onboarding";
import { Tour } from "./views/Tour";
import { Transforms } from "./views/Transforms";
import type { Capabilities, DictionaryEntry, DictationCapabilities, Job, MeetingAudioSource, Settings, Snippet } from "./types";

export default function App() {
  const { route, settingsBackground, setView, openJob, openTemplates, closeSettings } = useRoute();
  const { jobs, loading: jobsLoading, error: jobsError, refresh } = useJobs();
  const appearance = useAppearance();

  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [dictionary, setDictionary] = useState<DictionaryEntry[]>([]);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [recoveryRefresh, setRecoveryRefresh] = useState(0);
  const [dictationPreferences, setDictationPreferences] = useState<DictationPreferences | null>(null);
  const [dictationCapabilities, setDictationCapabilities] = useState<DictationCapabilities | null>(null);
  const [dictationPreferencesError, setDictationPreferencesError] = useState("");
  const [dictationCapabilitiesError, setDictationCapabilitiesError] = useState("");
  const preferencesRefreshID = useRef(0);
  const preferencesRevision = useRef(0);
  const capabilitiesRefreshID = useRef(0);
  const [nativeSnapshot, setNativeSnapshot] = useState<NativeWorkspaceSnapshot | null>(null);
  const [resumeSetup, setResumeSetup] = useState(false);
  const [dictationSetup, setDictationSetup] = useState<"permissions" | "shortcut" | null>(null);
  // The meeting whose Brief tab sent the user to Templates; set when they come back to it.
  const [briefReturn, setBriefReturn] = useState<string | null>(null);
  useEffect(() => { if (route.view !== "reader") setBriefReturn(null); }, [route.view]);
  const returnToBrief = (job: string) => { setBriefReturn(job); openJob(job); };
  // Where the next Settings sheet opens; forgotten once it is left, so the sidebar opens General.
  const [settingsSection, setSettingsSection] = useState<SectionKey>();
  useEffect(() => { if (route.view !== "settings") setSettingsSection(undefined); }, [route.view]);
  const openSettings = (section?: SectionKey) => { setSettingsSection(section); setView("settings"); };
  const [setupError, setSetupError] = useState("");
  const [savingSetup, setSavingSetup] = useState(false);
  const setupSave = useRef(false);

  const reloadDictionary = useCallback(() => {
    api.listDictionary().then(setDictionary).catch(() => setDictionary([]));
  }, []);

  const reloadSnippets = useCallback(() => {
    api.listSnippets().then(setSnippets).catch(() => setSnippets([]));
  }, []);

  const refreshNativeSnapshot = useCallback(async () => {
    try { setNativeSnapshot(await nativeBridge.snapshot()); }
    catch { setNativeSnapshot(null); }
  }, []);

  /** Only the flag is taken over, so that a save made in the meantime is not undone. */
  const refreshOutputFolder = useCallback(async () => {
    const { output_folder, output_folder_missing } = await api.getSettings();
    setSettings((current) => current && current.output_folder === output_folder ? { ...current, output_folder_missing } : current);
  }, []);
  // Settings shows these two problems; both can be fixed outside Parello.
  const inSettings = route.view === "settings";
  useEffect(() => { if (inSettings) void refreshOutputFolder().catch(() => {}); }, [inSettings, refreshOutputFolder]);
  useRecheck(inSettings && settings?.output_folder_missing === true, refreshOutputFolder);
  useRecheck(inSettings && nativeSnapshot?.permissions.accessibility === "denied", refreshNativeSnapshot);

  // Try Accessibility first; it can also authorize the key listener.
  async function fixDictationKey() {
    try {
      const permissions = nativeSnapshot?.permissions;
      if (permissions?.accessibility !== "granted" && permissions?.accessibility !== "not_required") {
        await nativeBridge.openSettings("accessibility");
      } else if (permissions.input_monitoring !== "granted") {
        setNativeSnapshot(await nativeBridge.requestInputMonitoring());
      } else {
        setNativeSnapshot(await nativeBridge.retryShortcuts());
      }
    } catch { /* the snapshot refresh on return reports the state */ }
  }

  const refreshDictationCapabilities = useCallback(async () => {
    const requestID = ++capabilitiesRefreshID.current;
    const revision = preferencesRevision.current;
    try {
      const next = await api.dictationCapabilities();
      if (requestID !== capabilitiesRefreshID.current || revision !== preferencesRevision.current) return;
      setDictationCapabilities(next);
      setDictationCapabilitiesError("");
    } catch (reason) {
      if (requestID !== capabilitiesRefreshID.current || revision !== preferencesRevision.current) return;
      setDictationCapabilities(null);
      setDictationCapabilitiesError(reason instanceof Error ? reason.message : "Model status could not be loaded.");
    }
  }, []);

  // "Settings…" in the Mac menu.
  useEffect(() => {
    const open = () => setView("settings");
    window.addEventListener("parello:open-settings", open);
    return () => window.removeEventListener("parello:open-settings", open);
  }, [setView]);

  const refreshSpeechCapabilities = useCallback(() => {
    void api.capabilities().then(setCaps).catch(() => {});
    void refreshDictationCapabilities();
  }, [refreshDictationCapabilities]);
  const speech = useSpeechSetup(refreshSpeechCapabilities);
  const reloadSpeech = speech.reload;
  // The onboarding is for people who never finished setup. The first answer at the start decides for the whole
  // session, so that it never replaces an app in use. "leaving" is the flight into Home.
  const [onboarding, setOnboarding] = useState<"undecided" | "open" | "leaving" | "closed">("undecided");
  if (onboarding === "undecided" && (dictationPreferences || dictationPreferencesError)) {
    setOnboarding(dictationPreferences?.setup_version === 0 ? "open" : "closed");
  }
  if (onboarding === "open" && dictationPreferences?.setup_version !== 0) setOnboarding("leaving");
  const needsOnboarding = onboarding === "open";
  // No Flow Bar and no dictation key before they work, so that a first user never meets their error.
  // A check that failed does not take them away.
  const canDictate = onboarding === "closed" && (speech.ready || (!speech.option && Boolean(speech.statusError)));
  useEffect(() => { void nativeBridge.dictationAvailable(canDictate).catch(() => {}); }, [canDictate]);
  const [touring, setTouring] = useState(false);
  const inSetup = needsOnboarding || resumeSetup;
  const localAi = useLocalAiSetup(speech.localAi, inSetup);
  // Tell the user when a background download finishes; only transitions seen in this session count.
  const wasInstalling = useRef(localAi.installing);
  const wasBusy = useRef(speech.busy);
  useEffect(() => {
    if (wasInstalling.current && localAi.finished) {
      nativeBridge.notifyReady("local-ai");
      void refreshDictationCapabilities();   // the Brief tab must stop offering the download
    }
    wasInstalling.current = localAi.installing;
  }, [localAi.installing, localAi.finished, refreshDictationCapabilities]);
  useEffect(() => {
    if (wasBusy.current && speech.ready) nativeBridge.notifyReady("speech");
    wasBusy.current = speech.busy;
  }, [speech.busy, speech.ready]);
  useEffect(() => {
    if (route.view === "settings" || route.view === "home") reloadSpeech();
  }, [route.view, reloadSpeech]);

  const refreshDictationPreferences = useCallback(async () => {
    const requestID = ++preferencesRefreshID.current;
    const revision = preferencesRevision.current;
    try {
      const next = await api.getDictationPreferences();
      if (requestID !== preferencesRefreshID.current || revision !== preferencesRevision.current) return;
      setDictationPreferences(next);
      setDictationPreferencesError("");
    } catch (reason) {
      if (requestID !== preferencesRefreshID.current || revision !== preferencesRevision.current) return;
      setDictationPreferencesError(reason instanceof Error ? reason.message : "Dictation settings could not be loaded.");
    }
  }, []);

  const acceptDictationPreferences = useCallback((next: DictationPreferences) => {
    preferencesRevision.current += 1;
    preferencesRefreshID.current += 1;
    setDictationPreferences(next);
    setDictationPreferencesError("");
  }, []);

  useEffect(() => {
    api.capabilities().then(setCaps).catch(() => {});
    api.getSettings().then(setSettings).catch(() => {});
    void refreshDictationPreferences();
    void refreshDictationCapabilities();
    reloadDictionary();
    reloadSnippets();
    void refreshNativeSnapshot();
  }, [reloadDictionary, reloadSnippets, refreshDictationCapabilities, refreshDictationPreferences, refreshNativeSnapshot]);

  useEffect(() => {
    if (route.view !== "settings" && route.view !== "transforms") return;
    void refreshDictationPreferences();
    void refreshDictationCapabilities();
    if (route.view === "settings") void refreshNativeSnapshot();
  }, [route.view, refreshDictationPreferences, refreshDictationCapabilities, refreshNativeSnapshot]);

  useEffect(() => {
    const refreshOnReturn = () => { if (document.visibilityState === "visible") void refreshNativeSnapshot(); };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [refreshNativeSnapshot]);

  const saveDictationPreferences = useCallback(async (patch: Partial<DictationPreferences>) => {
    const next = await api.updateDictationPreferences(patch);
    acceptDictationPreferences(next);
    await refreshDictationCapabilities();
  }, [acceptDictationPreferences, refreshDictationCapabilities]);

  async function leaveSpeechSetup() {
    if (setupSave.current) return;
    setupSave.current = true;
    setSavingSetup(true);
    setSetupError("");
    try {
      await saveDictationPreferences({ setup_version: 1, setup_skipped: !speech.ready });
    } catch (reason) {
      const why = reason instanceof Error ? reason.message : "Setup status could not be saved.";
      if (resumeSetup) toast(why, true);
      else setSetupError(why);
    } finally {
      // The later setup screen always lets the user out; the onboarding has its own way on.
      setResumeSetup(false);
      setupSave.current = false;
      setSavingSetup(false);
    }
  }

  function openSpeechSetup() {
    setResumeSetup(true);
    reloadSpeech();
  }

  const speechNeedsAttention = !speech.ready && Boolean(speech.busy || speech.option || speech.statusError);
  const speechPercent = speech.fraction === null ? null : Math.floor(speech.fraction * 100);
  // Transcribe and Dictation show this in place of their warning, also when the model has just arrived: they hear of it a moment later.
  const speechProgress = speech.ready || (speech.busy && !speech.cancelling)
    ? `Downloading the speech model…${speechPercent === null ? "" : ` ${speechPercent}%`}` : undefined;
  // The one download that Home and the sidebar tell about. Speech first: nothing works without it.
  const download = speech.busy && !speech.ready
    ? { text: speech.status, percent: speechPercent,
        keepRunning: !speech.cancelling, localAi: false }
    : speech.speakers?.status === "downloading"
      ? { text: "Downloading speaker labels…", percent: null, keepRunning: true, localAi: false }
      : localAi.installing
        ? { text: localAi.downloading ? "Downloading Local AI…" : localAi.progress, percent: localAi.percent,
            keepRunning: localAi.downloading, localAi: true }
        : null;
  const setupStatus = download
    ? download.localAi && download.percent !== null ? `${download.text} ${download.percent}%` : download.text
    : speechNeedsAttention
      ? speech.retry || speech.statusError || speech.option?.runtime_available === false
        ? `Speech model · ${speech.status}` : "Parello needs its speech model before it can transcribe or dictate."
      : !settings || settings.speaker_labels_hint === false ? undefined
        : speech.speakers?.status === "failed" ? "Speaker labels couldn’t download. Transcription still works."
          : speech.ready && speech.speakers?.status === "missing" ? "Speaker labels show who said what in a meeting. Optional, 33 MB." : undefined;
  // What is left on the card then is the offer of speaker labels.
  const speakerOffer = !download && !speechNeedsAttention && Boolean(setupStatus);
  async function dismissSpeakerHint() {
    try {
      setSettings(await api.updateSettings({ speaker_labels_hint: false }));
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "That could not be saved.", true);
    }
  }
  const permissions = nativeSnapshot?.permissions;
  const dictationPermissionProblem = !permissions ? null
    : permissions.microphone !== "granted" ? "Allow microphone access to dictate."
    : permissions.accessibility !== "granted" && permissions.accessibility !== "not_required"
      ? "Allow Accessibility so Parello can type into the app you’re using."
      : null;

  // Templates and Rewrites put their "Discard your changes?" question here while they are open.
  // Everything that takes the page away goes through it; Settings opens over the page and does not.
  const leaveGuard = useRef<((action: () => void) => void) | null>(null);
  const leave = useCallback((action: () => void) => {
    if (leaveGuard.current) leaveGuard.current(action); else action();
  }, []);
  const pageView = (route.view === "settings" ? settingsBackground : route).view;
  const goTo = (view: View) => {
    if (view === "settings" || view === pageView) setView(view); else leave(() => setView(view));
  };
  const goToJob = useCallback((id: string) => leave(() => openJob(id)), [leave, openJob]);

  const onLiveJob = useCallback((job: Job) => {
    void refresh();
    goToJob(job.id);
  }, [refresh, goToJob]);
  const onLiveInterrupted = useCallback(() => setRecoveryRefresh((value) => value + 1), []);
  const { live, start, stop, pause, resume } = useLiveSession(onLiveJob, onLiveInterrupted);
  const recordMeeting = useCallback((sources: MeetingAudioSource[]) => {
    void start({
      sources,
      deviceID: nativeSnapshot?.selected_audio_device_id ?? null,
      language: settings?.live_language ?? settings?.language ?? "auto",
    });
  }, [nativeSnapshot?.selected_audio_device_id, settings?.live_language, settings?.language, start]);
  // The reminder shows for the whole recording unless dismissed; a new recording shows it again.
  const [reminderDismissed, setReminderDismissed] = useState(false);
  useEffect(() => { if (!live.active) setReminderDismissed(false); }, [live.active]);
  useEffect(() => { setParrotQuiet(live.active); }, [live.active]);
  // Settings and a recording need the whole page.
  useEffect(() => { if (route.view === "settings" || live.active) setTouring(false); }, [route.view, live.active]);
  const showReminder = live.active && !reminderDismissed && settings?.recording_reminder !== false;
  const dismissReminder = useCallback(() => setReminderDismissed(true), []);
  const { warning: quiet, keep: keepRecording } = useQuietStop(live, settings?.quiet_stop ?? "stop", stop);
  useFlowBarMeeting({
    live,
    quiet,
    onKeep: keepRecording,
    reminder: settings?.recording_reminder !== false,
    indicator: settings?.recording_indicator !== false,
    suggestion: settings?.meeting_suggestion !== false,
    startBlockedReason: liveRecordingBlockReason(caps, settings),
    // The Flow Bar starts the same recording as the Record button, with the sources chosen on Transcribe.
    // Its "Record this meeting?" records both sides.
    onStart: (both) => recordMeeting(both ? ["microphone", "system"] : settings?.meeting_sources ?? ["microphone"]),
    onStop: stop,
    onShowLive: () => goTo("meetings"),
  });
  const generatingBriefs = jobs.filter(
    (job) => job.brief_generating && !(route.view === "reader" && route.job === job.id),
  );
  const pageRoute = route.view === "settings" ? settingsBackground : route;
  const sidebarView = route.view === "settings" ? "settings" : pageRoute.view;
  useEffect(() => {
    if (route.view !== "dictation") setDictationSetup(null);
  }, [route.view]);

  return (
    <>
      {(onboarding === "open" || onboarding === "leaving") && (
        <Onboarding
          speech={speech}
          localAi={localAi}
          snapshot={nativeSnapshot}
          name={settings?.display_name ?? ""}
          onSaveName={async (display_name) => { setSettings(await api.updateSettings({ display_name })); }}
          onRequestMicrophone={async () => { setNativeSnapshot(await nativeBridge.requestMicrophone()); }}
          onRequestInputMonitoring={async () => { setNativeSnapshot(await nativeBridge.requestInputMonitoring()); }}
          onOpenSystemSettings={async (section) => { await nativeBridge.openSettings(section); }}
          onRefreshSnapshot={refreshNativeSnapshot}
          onArmPractice={nativeBridge.armPractice}
          onDisarmPractice={nativeBridge.disarmPractice}
          onPracticeScope={nativeBridge.practiceScope}
          onFinish={(tour) => { setTouring(tour); setView("home"); void leaveSpeechSetup(); }}
          actionError={setupError}
          onOpenAnyway={() => { setTouring(false); setView("home"); setOnboarding("leaving"); }}
          leaving={onboarding === "leaving"}
          onLeft={() => setOnboarding("closed")}
        />
      )}
      {needsOnboarding ? null : resumeSetup ? (
        <SpeechSetupScreen
          speech={speech}
          localAi={localAi}
          saving={savingSetup}
          onSkip={() => { void leaveSpeechSetup(); }}
          onFinish={() => { void leaveSpeechSetup(); }}
        />
      ) : (
        <div className={`shell${onboarding === "leaving" ? " on-home" : ""}`}>
          <Sidebar view={sidebarView} recording={live.active} paused={live.pausedAt !== null} onNavigate={goTo}
                   status={<BackgroundStatus download={download} onOpenDownload={() => openSettings("models")}
                                             jobs={generatingBriefs} onOpenJob={goToJob} />} />
          <main>
            <InterruptedRecordings refreshToken={recoveryRefresh} busy={live.active || jobs.some(isActive)} onRecovered={onLiveJob} />
            {live.active && pageRoute.view !== "meetings" && (
              <LiveReturn live={live} onReturn={() => goTo("meetings")} />
            )}

            {pageRoute.view === "home" && (
              <Home
                name={settings?.display_name ?? ""}
                jobs={jobs}
                jobsLoading={jobsLoading}
                jobsError={jobsError}
                setupStatus={setupStatus}
                setupNote={download?.keepRunning ? KEEP_RUNNING : undefined}
                setupLabel={download ? "View download"
                  : speakerOffer ? speech.speakers?.status === "failed" ? "Retry download" : "Download speaker labels"
                    : "Finish speech setup"}
                speechFraction={speech.fraction}
                onDismissSetup={speakerOffer ? () => void dismissSpeakerHint() : undefined}
                onFinishSetup={download?.localAi ? () => openSettings("models")
                  : speakerOffer ? () => void speech.downloadSpeakers() : openSpeechSetup}
                onOpenJob={openJob}
                onOpenDictation={() => setView("dictation")}
                onRetryJobs={() => { void refresh(); }}
              />
            )}

            {pageRoute.view === "meetings" && (
              <Meetings
                speechProgress={speechProgress}
                jobs={jobs}
                jobsLoading={jobsLoading}
                jobsError={jobsError}
                capabilities={caps}
                settings={settings}
                recording={live.active}
                live={live}
                onStop={stop}
                onPause={pause}
                onResume={resume}
                microphoneDenied={permissions?.microphone === "denied" || permissions?.microphone === "restricted"}
                reminder={showReminder}
                onDismissReminder={dismissReminder}
                quiet={quiet}
                onKeep={keepRecording}
                recordingNotice={!live.active ? live.notice : null}
                onOpenJob={openJob}
                onRefreshJobs={refresh}
                onRetryJobs={refresh}
                onRecord={recordMeeting}
                onOpenSettings={() => openSettings("models")}
                onFinishSetup={openSpeechSetup}
                onOpenSystemSettings={() => { void nativeBridge.openSettings("microphone").catch(() => {}); }}
                onSettingsChange={setSettings}
              />
            )}

            {pageRoute.view === "dictation" && (
              <Dictation
                speechProgress={speechProgress}
                capabilities={dictationCapabilities}
                capabilitiesError={dictationCapabilitiesError}
                dictationKey={nativeSnapshot?.shortcuts.key ?? null}
                dictationKeyProblem={canDictate && nativeSnapshot && !nativeSnapshot.shortcuts.running ? nativeSnapshot.shortcuts.error : null}
                onFixDictationKey={() => void fixDictationKey()}
                dictationKeyRecoveryLabel={permissions?.accessibility === "granted" && permissions.input_monitoring === "granted" ? "Try again" : undefined}
                onChangeShortcut={() => setDictationSetup("shortcut")}
                onOpenRewrites={() => setView("transforms")}
                language={dictationPreferences?.language ?? null}
                languages={caps?.languages ?? []}
                onSaveLanguage={(language) => saveDictationPreferences({ language })}
                setupNeedsAttention={speechNeedsAttention}
                permissionProblem={dictationPermissionProblem}
                onFinishSetup={openSpeechSetup}
                onSetupPermissions={() => setDictationSetup("permissions")}
              />
            )}

            {pageRoute.view === "reader" && pageRoute.job && (
              <Reader jobId={pageRoute.job} jobs={jobs}
                speakerPackReady={speech.speakers?.status === "ready"}
                speakerPackMissing={speech.speakers?.status === "missing"}
                      polishModel={dictationPreferences?.local_model}
                      missingModel={dictationCapabilities?.cleanup.model_status === "missing" ? {
                        size: speech.localAi?.options.find(({ id }) => id === dictationPreferences?.local_model)?.size_label ?? null,
                        onInstalled: () => { void refreshDictationCapabilities(); reloadSpeech(); },
                      } : undefined}
                      briefTemplate={settings?.brief_template}
                      openBrief={briefReturn === pageRoute.job}
                      onOpenModels={() => openSettings("models")}
                      onManageTemplates={() => openTemplates(pageRoute.job)}
                       onBriefTemplate={(brief_template) => { if (settings) void api.updateSettings({ brief_template }).then(setSettings).catch(() => {}); }}
                      onBack={() => setView("meetings")} onOpenJob={openJob} onRefresh={refresh} />
            )}

            {pageRoute.view === "templates" && (
              <Templates
                leaveGuard={leaveGuard}
                fromMeeting={Boolean(pageRoute.job)}
                onBack={() => pageRoute.job && returnToBrief(pageRoute.job)}
                onUse={(id) => {
                  const job = pageRoute.job;
                  if (!job) return;
                  // Select the new template for the meeting's Brief tab; generating stays an explicit click.
                  pickBriefTemplate(job, id);
                  void api.updateSettings({ brief_template: id }).then(setSettings).catch(() => {})
                    .then(() => returnToBrief(job));
                }}
              />
            )}
            {pageRoute.view === "dictionary" && <Dictionary entries={dictionary} onChanged={reloadDictionary} />}
            {pageRoute.view === "snippets" && <Snippets entries={snippets} onChanged={reloadSnippets} />}
            {pageRoute.view === "transforms" && (
              <Transforms
                leaveGuard={leaveGuard}
                preferences={dictationPreferences}
                capabilities={dictationCapabilities}
                preferencesError={dictationPreferencesError}
                capabilitiesError={dictationCapabilitiesError}
                onRetryPreferences={refreshDictationPreferences}
                onRetryCapabilities={refreshDictationCapabilities}
                onPreferencesChanged={acceptDictationPreferences}
                onOpenModels={() => openSettings("models")}
              />
            )}
          </main>
        </div>
      )}

      {!inSetup && route.view === "dictation" && dictationSetup && (
        <DictationSetup
          capabilities={dictationCapabilities}
          snapshot={nativeSnapshot}
          mode={dictationSetup}
          onRequestMicrophone={async () => { setNativeSnapshot(await nativeBridge.requestMicrophone()); }}
          onRequestInputMonitoring={async () => { setNativeSnapshot(await nativeBridge.requestInputMonitoring()); }}
          onOpenSystemSettings={async (section) => { await nativeBridge.openSettings(section); }}
          onRefreshSnapshot={refreshNativeSnapshot}
          onSaveShortcuts={async (key) => { setNativeSnapshot(await nativeBridge.updateShortcuts(key)); }}
          onArmPractice={nativeBridge.armPractice}
          onDisarmPractice={nativeBridge.disarmPractice}
          onPracticeScope={nativeBridge.practiceScope}
          onFinish={() => setDictationSetup(null)}
        />
      )}

      {!inSetup && settings && (
        <SettingsModal
          open={route.view === "settings"}
          initialSection={settingsSection}
          onClose={() => { reloadSpeech(); closeSettings(); }}
          settings={settings}
          preferences={dictationPreferences}
          preferencesError={dictationPreferencesError}
          onRetryPreferences={refreshDictationPreferences}
          dictationCapabilities={dictationCapabilities}
          capabilitiesError={dictationCapabilitiesError}
          onRetryCapabilities={refreshDictationCapabilities}
          onSpeechPreparationChanged={reloadSpeech}
          speakers={speech.speakers && {
            status: speech.speakerRequest ? "downloading" : speech.speakers.status,
            download: () => void speech.downloadSpeakers(),
          }}
          nativeSnapshot={nativeSnapshot}
          onSettingsSaved={setSettings}
          onPreferencesChanged={acceptDictationPreferences}
          onCapabilitiesChanged={setDictationCapabilities}
          onNativeSnapshotChanged={setNativeSnapshot}
          onSaveAudioDevice={(deviceID) => nativeBridge.updateAudioInputDevice(deviceID)}
          onSaveFlowBarEdge={(edge) => nativeBridge.updateFlowBarEdge(edge)}
          appearanceMode={appearance.mode}
          appearanceError={appearance.error}
          appearanceSaving={appearance.saving}
          onAppearanceChange={appearance.updateAppearance}
          onStartTour={live.active ? undefined : () => leave(() => { setView("home"); setTouring(true); })}
        />
      )}

      {live.active && pageRoute.view !== "meetings" && <LivePanel live={live}
        speakerish={!!settings && settings.mode !== "transcribe" && caps?.diarization_available === true}
        onStop={stop} onPause={pause} onResume={resume} reminder={showReminder} onDismissReminder={dismissReminder} quiet={quiet} onKeep={keepRecording} />}
      {touring && onboarding === "closed" && (
        <Tour view={pageRoute.view} shortcut={nativeSnapshot?.shortcuts.label ?? "your shortcut"} speechReady={canDictate} onShow={setView}
          onFlowBar={nativeBridge.showFlowBar} onEnd={() => setTouring(false)} />
      )}
      <Toasts />
    </>
  );
}
