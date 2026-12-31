import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { overview, row } from "../components/modelsFixture";
import { useLocalAiSetup } from "../hooks/useLocalAiSetup";
import { useSpeechSetup } from "../hooks/useSpeechSetup";
import { KEEP_RUNNING } from "../models/preparationState";
import type { DictationCapabilities, LocalModelCheck, LocalModelInstall } from "../types";
import { DictationSetup, SpeechSetupScreen, type DictationSetupProps, type SpeechSetupScreenProps } from "./Setup";
import { snap } from "./snapshotFixture";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const ready: DictationCapabilities = {
  stt: { status: "ready", backend: "parakeet", model: "parakeet", cached: true, profile: "accurate", language: "auto", language_compatible: true, partials: false, error: null },
  cleanup: { status: "unavailable", model: "qwen3.5:4b", size_bytes: null, context_length: null, error: null, latency_profile: null, memory_profile: null },
};
const missing: DictationCapabilities = { ...ready, stt: { ...ready.stt, status: "unavailable", cached: false } };

function installedOverview(patch: Parameters<typeof overview>[0] = {}) {
  return overview(patch, { dictation: { ready: true, options: row("dictation").options.map((option) => ({ ...option, ready: true })) } });
}

function setup(patch: Partial<Omit<SpeechSetupScreenProps, "speech" | "localAi">> = {}) {
  const props = { onSkip: vi.fn(), onFinish: vi.fn(), ...patch };
  const refresh = vi.fn();
  function Harness() {
    const speech = useSpeechSetup(refresh);
    const localAi = useLocalAiSetup(speech.localAi, true);
    return <SpeechSetupScreen {...props} speech={speech} localAi={localAi} />;
  }
  render(<Harness />);
  return { props, user: userEvent.setup(), refresh };
}

function setupDictation(patch: Partial<DictationSetupProps> = {}) {
  const props: DictationSetupProps = {
    capabilities: ready, snapshot: snap(), mode: "permissions",
    onRequestMicrophone: vi.fn(async () => {}), onRequestInputMonitoring: vi.fn(async () => {}), onOpenSystemSettings: vi.fn(async () => {}),
    onRefreshSnapshot: vi.fn(async () => {}), onSaveShortcuts: vi.fn(async () => {}),
    onArmPractice: vi.fn(async (_id: string) => {}), onDisarmPractice: vi.fn(async (_id: string) => {}),
    onPracticeScope: vi.fn(async (_active: boolean) => {}),
    onFinish: vi.fn(), ...patch,
  };
  render(<DictationSetup {...props} />);
  return { props, user: userEvent.setup() };
}
const heading = (name: string) => screen.getByRole("heading", { name });

it("labels the first step and can leave setup without downloading", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const { props, user } = setup();
  expect(heading("Finish speech setup")).toBeTruthy();
  expect(screen.queryByRole("img", { name: "Step 1 of 3" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  await user.keyboard("{Escape}");
  expect(props.onSkip).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Set up later" }));
  expect(props.onSkip).toHaveBeenCalledOnce();
});

it("shows one deduplicated speech model row and downloads it", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const download = vi.spyOn(api, "downloadModel").mockResolvedValue({ status: "downloading", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3", error: null, phase: "connecting", request_id: "r1" });
  const { props, user } = setup();
  expect(heading("Finish speech setup")).toBeTruthy();
  expect(download).not.toHaveBeenCalled();
  expect(await screen.findByText("Speech model · 2.5 GB")).toBeTruthy();
  expect(screen.queryByText(/Dictation speech|Meeting transcription/)).toBeNull();
  expect(screen.getAllByRole("button", { name: "Download speech model · 2.5 GB" }).length).toBe(1);
  await user.click(screen.getByRole("button", { name: "Download speech model · 2.5 GB" }));
  expect(download).toHaveBeenCalledWith("dictation");
  // The screen stays and follows the download; the button is gone, so the heading takes the focus.
  expect(props.onSkip).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(heading("Finish speech setup"));
  expect(screen.getByRole("button", { name: "Continue in background" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Cancel download" })).toBeTruthy();
  expect(screen.getByText(KEEP_RUNNING)).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Practice dictation" })).toBeNull();
});

const connecting = () => ({ ...overview().operation, status: "downloading" as const, backend: "parakeet", phase: "connecting" as const });
const rowOf = (name: string) => screen.getByText(name).closest(".list-row");

it.each([["before", overview()], ["after", installedOverview()]])(
  "downloads speaker labels from their own button %s speech is ready", async (_when, models) => {
    vi.spyOn(api, "getModels").mockResolvedValue({ ...models, speaker_pack: { status: "missing" } });
    const speechDownload = vi.spyOn(api, "downloadModel");
    const speakerDownload = vi.spyOn(api, "downloadSpeakerPack").mockResolvedValue({ status: "downloading" });
    const { props, user } = setup();
    const button = await screen.findByRole("button", { name: "Download speaker labels" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(speakerDownload).not.toHaveBeenCalled();
    await user.click(button);
    expect(speakerDownload).toHaveBeenCalledOnce();
    expect(speechDownload).not.toHaveBeenCalled();
    expect(props.onSkip).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Download speaker labels" })).toBeNull();
    expect(document.activeElement).toBe(rowOf("Speaker labels · 33 MB"));
  });

it("keeps the speech download on offer while speaker labels download, and the other way round", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue({ ...overview(), speaker_pack: { status: "failed" } });
  const speechDownload = vi.spyOn(api, "downloadModel").mockResolvedValue(connecting());
  const speakerDownload = vi.spyOn(api, "downloadSpeakerPack").mockResolvedValue({ status: "downloading" });
  const { user } = setup();
  await user.click(await screen.findByRole("button", { name: "Download speaker labels" }));
  await user.click(screen.getByRole("button", { name: "Download speech model · 2.5 GB" }));
  expect(speechDownload).toHaveBeenCalledWith("dictation");
  expect(speakerDownload).toHaveBeenCalledOnce();

  cleanup();
  speakerDownload.mockClear();
  vi.mocked(api.getModels).mockResolvedValue({ ...overview({ operation: connecting() }), speaker_pack: { status: "missing" } });
  vi.spyOn(api, "getDictationModelDownload").mockResolvedValue(connecting());
  const second = setup();
  await second.user.click(await screen.findByRole("button", { name: "Download speaker labels" }));
  expect(speakerDownload).toHaveBeenCalledOnce();
});

it("ignores retired meeting models in older model responses", async () => {
  const retired = "mlx-community/retired-model";
  vi.spyOn(api, "getModels").mockResolvedValue(overview({}, { meeting: {
    effective: { model: retired, family: "retired" },
    live_info: { model: "mlx-community/live-model", label: "Live Model", size_label: "1 GB", size_bytes: 1, runtime_available: true, ready: false, disk_warning: null },
  } }));
  setup();
  await screen.findByRole("button", { name: "Download speech model · 2.5 GB" });
  expect(screen.queryByText(/Live Model/)).toBeNull();
});

it("shows progress with cancel, and a plain Download after the person’s own cancel", async () => {
  const model = "mlx-community/parakeet-tdt-0.6b-v3";
  const busy = { status: "downloading" as const, backend: "parakeet", model, error: null, phase: "downloading" as const, request_id: "r1", downloaded_bytes: 500, total_bytes: 1000 };
  const getModels = vi.spyOn(api, "getModels").mockResolvedValue(overview({ operation: busy }));
  const stopped = { ...busy, status: "idle" as const, phase: "cancelled" as const };
  const cancel = vi.spyOn(api, "cancelModelPreparation").mockResolvedValue(stopped);
  const { user } = setup();
  expect((await screen.findByRole("progressbar")).getAttribute("value")).toBe("0.5");
  getModels.mockResolvedValue(overview({ operation: stopped }));
  await user.click(screen.getByRole("button", { name: "Cancel download" }));
  expect(cancel).toHaveBeenCalledWith("r1");
  expect(await screen.findByRole("button", { name: "Download speech model · 2.5 GB" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry download" })).toBeNull();
  expect(screen.getByText("Download cancelled")).toBeTruthy();
});

it("says in the row why the speech model is not there", async () => {
  vi.spyOn(api, "getModels").mockRejectedValue(new Error("Parello didn’t answer. Try again in a moment."));
  setup();
  expect(await screen.findByText("Could not be checked")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("Parello didn’t answer. Try again in a moment.");
  cleanup();
  const { options } = overview().roles.find(({ role }) => role === "dictation")!;
  vi.mocked(api.getModels).mockResolvedValue(overview({}, { dictation: { options: options.map((option) => ({ ...option, runtime_available: false })) } }));
  setup();
  expect(await screen.findByText("Not available")).toBeTruthy();
  expect(screen.getByText("Quit Parello and open it again. If that doesn’t help, reinstall Parello.")).toBeTruthy();
});

it("reports a failed download and keeps Retry and Continue available", async () => {
  const model = "mlx-community/parakeet-tdt-0.6b-v3";
  vi.spyOn(api, "getModels").mockResolvedValue(overview({ operation: { status: "failed", backend: "parakeet", model, error: "Network lost.", phase: "failed", request_id: "r2" } }));
  const { refresh } = setup();
  expect((await screen.findByRole("alert")).textContent).toBe("Network lost.");
  expect(screen.getByRole("button", { name: "Retry download" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Set up later" })).toBeTruthy();
  expect(refresh).toHaveBeenCalled();
});

it("shows an installed model even after a previous download was cancelled", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(installedOverview({ operation: { ...overview().operation, phase: "cancelled" } }));
  setup();
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Download/i })).toBeNull();
});

it("rechecks cache readiness before offering a duplicate download when preparation just completed", async () => {
  const operation = { ...overview().operation, status: "ready" as const, phase: "ready" as const, request_id: "r1" };
  let finishRead!: (value: ReturnType<typeof overview>) => void;
  const refreshed = new Promise<ReturnType<typeof overview>>((resolve) => { finishRead = resolve; });
  const getModels = vi.spyOn(api, "getModels").mockResolvedValueOnce(overview({ operation })).mockReturnValue(refreshed);
  setup();
  await act(async () => {});
  expect(getModels).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: /Download speech model/ })).toBeNull();
  finishRead(installedOverview({ operation }));
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
});

it("opens Parello with cached speech even when the optional speaker download failed", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(installedOverview({
    operation: { ...overview().operation, status: "failed", phase: "failed", error: "Old speech failure." },
    speaker_pack: { status: "failed" },
  }));
  const speechDownload = vi.spyOn(api, "downloadModel");
  const { props, user } = setup();
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
  expect(screen.getByText("Download failed. You can still transcribe without speaker labels.")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open Parello" }));
  expect(props.onFinish).toHaveBeenCalledOnce();
  expect(speechDownload).not.toHaveBeenCalled();
});

const localCheck = (patch: Partial<LocalModelCheck> = {}): LocalModelCheck => ({
  model: "qwen3.5:4b", installed: false, size_bytes: 9_500_000_000, need_gb: 8, memory_gb: 24, free_disk_gb: 300,
  fit: "fits", disk: "ok", ollama: "running", can_download: true, message: "", ...patch,
});
const localInstall = (patch: Partial<LocalModelInstall> = {}): LocalModelInstall => ({
  state: "idle", model: null, completed: 0, total: 0, message: "", ...patch,
});
const localTitle = "Local AI model · 9.5 GB";

function localSetup(check = localCheck(), models = overview()) {
  vi.spyOn(api, "getModels").mockResolvedValue(models);
  vi.spyOn(api, "checkLocalModel").mockResolvedValue(check);
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
  return setup();
}

it("offers Local AI with its own button and nothing ticked", async () => {
  const install = vi.spyOn(api, "installLocalModel");
  localSetup();
  expect(await screen.findByRole("button", { name: "Download Local AI model" })).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText(localTitle)).toBeTruthy();
  expect(screen.getByText("Optional. Writes meeting summaries (briefs), polishes transcripts and cleans up dictation. Qwen 3.5 4B, recommended for this Mac.")).toBeTruthy();
  expect(install).not.toHaveBeenCalled();
});

it.each([["before", overview()], ["after", installedOverview()]])(
  "installs Local AI from its own button %s speech is ready, and follows its progress", async (_when, models) => {
    const check = localCheck();
    vi.spyOn(api, "getModels").mockResolvedValue(models);
    vi.spyOn(api, "checkLocalModel").mockResolvedValue(check);
    const poll = vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall());
    const speechDownload = vi.spyOn(api, "downloadModel");
    const install = vi.spyOn(api, "installLocalModel").mockResolvedValue(localInstall({ state: "downloading", model: check.model, completed: 1, total: 4 }));
    const { props, user } = setup();
    await user.click(await screen.findByRole("button", { name: "Download Local AI model" }));
    expect(install).toHaveBeenCalledWith("qwen3.5:4b");
    expect(speechDownload).not.toHaveBeenCalled();
    expect(props.onSkip).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(rowOf(localTitle));
    expect(await screen.findByText("Downloading… 25%")).toBeTruthy();
    poll.mockResolvedValue(localInstall({ state: "ready", model: check.model }));
    expect(await screen.findByText("Ready on this Mac", {}, { timeout: 3000 })).toBeTruthy();
  });

it("downloads only the speech model with the main button", async () => {
  const install = vi.spyOn(api, "installLocalModel");
  vi.spyOn(api, "downloadModel").mockResolvedValue(connecting());
  const { user } = localSetup();
  await screen.findByRole("button", { name: "Download Local AI model" });
  await user.click(screen.getByRole("button", { name: "Download speech model · 2.5 GB" }));
  expect(install).not.toHaveBeenCalled();
});

it("shows an installed Local AI model without a button", async () => {
  localSetup(localCheck({ installed: true }));
  expect(await screen.findByText("Ready on this Mac")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download Local AI model" })).toBeNull();
});

it("says Local AI is starting while Ollama is not running", async () => {
  localSetup(localCheck({ ollama: "not_running", can_download: false }));
  expect(await screen.findByText("Local AI is starting…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download Local AI model" })).toBeNull();
});

it("opens Parello while Local AI is still downloading", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(installedOverview());
  vi.spyOn(api, "checkLocalModel").mockResolvedValue(localCheck());
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(localInstall({ state: "downloading", model: "qwen3.5:4b", completed: 1, total: 2 }));
  const { props, user } = setup();
  expect(await screen.findByText("Downloading… 50%")).toBeTruthy();
  expect(screen.getByText(KEEP_RUNNING)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open Parello" }));
  expect(props.onFinish).toHaveBeenCalledOnce();
});

it("offers Accessibility before requesting separate shortcut access", async () => {
  const { props, user } = setupDictation({ snapshot: snap({ microphone: "not_determined", input_monitoring: "denied", accessibility: "denied" }) });
  expect(screen.queryByRole("button", { name: "Allow Input Monitoring" })).toBeNull();
  expect(props.onRequestMicrophone).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Allow Microphone" }));
  expect(props.onRequestMicrophone).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Allow Input Monitoring" })).toBeNull();
  expect(props.onRequestInputMonitoring).not.toHaveBeenCalled();
  const ax = screen.getByText("Accessibility").closest(".list-row") as HTMLElement;
  await user.click(within(ax).getByRole("button", { name: "Open System Settings for Accessibility" }));
  expect(props.onOpenSystemSettings).toHaveBeenCalledWith("accessibility");
  expect((screen.getByRole("button", { name: "Done" }) as HTMLButtonElement).disabled).toBe(false);
});

it("offers separate Input Monitoring only when Accessibility is allowed and the shortcut still needs access", async () => {
  const snapshot = snap({ input_monitoring: "denied" });
  setupDictation({ snapshot });
  expect(screen.queryByText("Input Monitoring")).toBeNull();

  cleanup();
  const { props, user } = setupDictation({
    snapshot: { ...snapshot, shortcuts: { ...snapshot.shortcuts, running: false } },
  });
  await user.click(screen.getByRole("button", { name: "Allow Input Monitoring" }));
  expect(props.onRequestInputMonitoring).toHaveBeenCalledOnce();
});

it("shows granted permissions as allowed", () => {
  setupDictation({ snapshot: snap({ accessibility: "denied" }) });
  expect(screen.getAllByRole("img", { name: "Allowed" }).length).toBe(1);
});

it("applies a new shortcut at once and goes straight to practising with it", async () => {
  const { props, user } = setupDictation({ mode: "shortcut" });
  const field = screen.getByRole("textbox", { name: "Practice dictation" });
  await user.click(screen.getByRole("button", { name: "⌥ Space" }));
  expect(props.onSaveShortcuts).toHaveBeenCalledExactlyOnceWith("alt+space");
  expect(document.activeElement).toBe(field);
  expect(props.onArmPractice).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "F5" }));
  expect(document.activeElement).toBe(field);
  expect(props.onArmPractice).toHaveBeenCalledTimes(2);
  expect(props.onFinish).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(props.onFinish).toHaveBeenCalledOnce();
});

it("replaces practice with an honest reason until the speech model is ready", async () => {
  setupDictation({ mode: "shortcut", capabilities: missing });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Download the speech model before practicing.")).toBeTruthy();
});

it("practises locally, keeps the words in the window and finishes", async () => {
  const { props, user } = setupDictation({ mode: "shortcut" });
  expect(heading("Change dictation shortcut")).toBeTruthy();
  const field = screen.getByRole("textbox", { name: "Practice dictation" }) as HTMLTextAreaElement;
  expect(props.onArmPractice).not.toHaveBeenCalled();
  await user.click(field);
  expect(props.onArmPractice).toHaveBeenCalledOnce();
  const armId = vi.mocked(props.onArmPractice).mock.calls[0][0];
  async function emit(event: string, text = "") {
    await act(async () => { window.dispatchEvent(new CustomEvent(`parello:practice-${event}`, { detail: { armId, text } })); });
  }
  await emit("ready");
  expect(screen.getByText("Listening…")).toBeTruthy();
  await emit("stopping");
  expect(screen.getByText("Transcribing…")).toBeTruthy();
  await emit("result", "Parello keeps my words on this Mac.");
  expect(field.value).toBe("Parello keeps my words on this Mac.");
  await act(async () => { field.blur(); });
  expect(props.onDisarmPractice).toHaveBeenCalledWith(armId);
  await user.click(field);
  await emit("result", "A late result from the old practice.");
  expect(field.value).toBe("Parello keeps my words on this Mac.");
  expect(props.onFinish).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(props.onFinish).toHaveBeenCalledOnce();
});

it("closes task permissions by Escape without enabling practice", async () => {
  const { props, user } = setupDictation();
  await user.keyboard("{Escape}");
  expect(props.onFinish).toHaveBeenCalledOnce();
  expect(props.onPracticeScope).not.toHaveBeenCalled();
});
