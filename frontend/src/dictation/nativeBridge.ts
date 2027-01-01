import type { AppearanceMode, AutoUpdateState, Box, FlowBarEdge, NativeBridgeAction, NativeMeetingState, NativeWorkspaceSnapshot, UpdateCheckResult } from "./types";

type ReplyHandler = { postMessage: (message: NativeBridgeAction) => Promise<unknown> };
type NativeWindow = Window & {
  webkit?: { messageHandlers?: { parello?: ReplyHandler } };
};

export function hasNativeBridge(): boolean {
  return typeof window !== "undefined" && Boolean((window as NativeWindow).webkit?.messageHandlers?.parello);
}

async function callNative<T>(action: NativeBridgeAction): Promise<T> {
  const handler = (window as NativeWindow).webkit?.messageHandlers?.parello;
  if (!handler) throw new Error("This action is available in the Parello desktop app.");
  const response = await handler.postMessage(action) as { ok?: boolean; value?: T; error?: string } | T;
  if (response && typeof response === "object" && "ok" in response) {
    if (!response.ok) throw new Error(response.error || "Parello could not complete that action.");
    return response.value as T;
  }
  return response as T;
}

export const nativeBridge = {
  snapshot: () => callNative<NativeWorkspaceSnapshot>({ type: "snapshot" }),
  requestMicrophone: () => callNative<NativeWorkspaceSnapshot>({ type: "permissions.request", permission: "microphone" }),
  requestInputMonitoring: () => callNative<NativeWorkspaceSnapshot>({ type: "permissions.request", permission: "input_monitoring" }),
  retryShortcuts: () => callNative<NativeWorkspaceSnapshot>({ type: "shortcuts.retry" }),
  openSettings: (section: "microphone" | "accessibility" | "input_monitoring" | "keyboard" | "system_audio") =>
    callNative<{ opened: boolean }>({ type: "settings.open", section }),
  updateShortcuts: (key: string) =>
    callNative<NativeWorkspaceSnapshot>({ type: "shortcuts.update", key }),
  updateAudioInputDevice: (deviceID: string | null) =>
    callNative<NativeWorkspaceSnapshot>({ type: "audio-device.update", deviceID }),
  updateAppearance: (mode: AppearanceMode) =>
    callNative<NativeWorkspaceSnapshot>({ type: "appearance.update", mode }),
  updateFlowBarEdge: (edge: FlowBarEdge) =>
    callNative<NativeWorkspaceSnapshot>({ type: "flowbar.position.update", edge }),
  /** For the tour: opens or closes the Flow Bar, and answers with its place in the page. */
  showFlowBar: (active: boolean) => callNative<Box | null>({ type: "flowbar.show", active }),
  /** Until this says yes, there is no Flow Bar and the dictation key does nothing. */
  dictationAvailable: (active: boolean) => callNative<unknown>({ type: "dictation.available", active }),
  reportMeetingState: (report: NativeMeetingState) =>
    callNative<{ accepted: boolean }>({ type: "meeting.state", ...report }),
  revealOutputFile: (jobID: string, name: string) =>
    callNative<{ revealed: boolean }>({ type: "file.reveal", jobID, name }),
  /** A recording's folder, or without a job the output folder from Settings. */
  openOutputFolder: (jobID?: string) =>
    callNative<{ revealed: boolean }>(jobID === undefined ? { type: "folder.reveal" } : { type: "folder.reveal", jobID }),
  chooseOutputFolder: () =>
    callNative<{ path: string | null }>({ type: "output-folder.choose" }),
  checkForUpdates: () => callNative<UpdateCheckResult>({ type: "update.check" }),
  autoUpdate: (enabled?: boolean) =>
    callNative<AutoUpdateState>(enabled === undefined ? { type: "update.auto" } : { type: "update.auto", enabled }),
  armPractice: (armId: string) => callNative<unknown>({ type: "practice.arm", armId }),
  disarmPractice: (armId: string) => callNative<unknown>({ type: "practice.disarm", armId }),
  practiceScope: (active: boolean) => callNative<unknown>({ type: "practice.scope", active }),
  startMeetingCapture: (sources: Array<"microphone" | "system">, deviceID: string | null) =>
    callNative<{ started: boolean; sources?: Array<"microphone" | "system"> }>({ type: "meeting.capture.start", sources, deviceID }),
  /** Whether a call or meeting app is using the microphone right now. */
  callIsRunning: () => callNative<{ active: boolean }>({ type: "call.check" }),
  stopMeetingCapture: () => callNative<{ stopped: boolean }>({ type: "meeting.capture.stop" }),
  // Fire and forget: a missing bridge or a failed post must never break the app.
  notifyReady: (what: "local-ai" | "speech") => {
    if (hasNativeBridge()) void callNative<unknown>({ type: "notify.ready", what }).catch(() => undefined);
  },
  cancelMeetingCapture: () => callNative<{ cancelled: boolean }>({ type: "meeting.capture.cancel" }),
};
