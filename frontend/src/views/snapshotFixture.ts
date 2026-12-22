import type { NativeWorkspaceSnapshot } from "../dictation/types";

export const snap = (permissions: Partial<NativeWorkspaceSnapshot["permissions"]> = {}): NativeWorkspaceSnapshot => ({
  permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "granted", ...permissions },
  shortcuts: { key: "fn", label: "fn", running: true, error: null }, audio_devices: [], selected_audio_device_id: null,
});
