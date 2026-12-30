import type { ComponentProps } from "react";
import { waitFor, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { Toasts } from "./ui/Toast";
import { overview } from "./modelsFixture";
import { nativeBridge } from "../dictation/nativeBridge";
import { SettingsModal } from "./SettingsModal";
import type { DictationPreferences } from "../dictation/types";
import type { Settings } from "../types";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const settings: Settings = {
  mode: "transcribe", language: "auto", num_speakers: null, min_speakers: null,
  max_speakers: null, speaker_names: "", initial_prompt: "", timestamps: false,
  llm_local_model: "qwen3.5:4b", recording_reminder: true, recording_indicator: true, meeting_suggestion: true, speaker_labels_hint: true, quiet_stop: "stop", audio_retention: "keep", brief_template: "protocol", brief_language: "auto", display_name: "",
};
const preferences: DictationPreferences = {
  version: 1, setup_version: 1, setup_skipped: false, history_enabled: true,
  audio_retention: "never", language: "auto", stt_profile: "accurate",
  cleanup_enabled: true, local_model: "qwen3.5:4b",
};
const emptyNativeSnapshot = {
  permissions: { microphone: "granted" as const, accessibility: "denied" as const, input_monitoring: "not_required" as const },
  shortcuts: { key: "fn", label: "fn", running: true, error: null },
  audio_devices: [],
  selected_audio_device_id: null,
};

it("shows the supported settings categories and closes with Done", async () => {
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(
    <SettingsModal open onClose={onClose} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} />,
  );

  for (const name of ["General", "Permissions", "Models", "Privacy", "Version"]) {
    expect(screen.getByRole("button", { name })).toBeTruthy();
  }
  expect(screen.queryByRole("button", { name: "Meetings" })).toBeNull();
  expect(screen.getAllByRole("button", { name: /^(General|Permissions|Models|Privacy|Version)$/ })).toHaveLength(5);
  expect(screen.queryByText(/Billing|Team|Connector/i)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("lets the user choose Auto, Light or Dark appearance", async () => {
  const onAppearanceChange = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false}
      onAppearanceChange={onAppearanceChange} />,
  );

  const group = screen.getByRole("group", { name: "Appearance" });
  expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["Auto", "Light", "Dark"]);
  expect(within(group).getByRole("button", { name: "Auto" }).getAttribute("aria-pressed")).toBe("true");
  await user.click(within(group).getByRole("button", { name: "Dark" }));

  expect(onAppearanceChange).toHaveBeenCalledWith("dark");
});

it("lets the user choose where the Flow Bar rests", async () => {
  const onSaveFlowBarEdge = vi.fn().mockResolvedValue({ ...emptyNativeSnapshot, flow_bar_edge: "left" });
  const onNativeSnapshotChanged = vi.fn();
  const user = userEvent.setup();
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={{ ...emptyNativeSnapshot, flow_bar_edge: "top" }}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={onNativeSnapshotChanged} onSaveAudioDevice={vi.fn()} onSaveFlowBarEdge={onSaveFlowBarEdge}
      appearanceMode="system" appearanceError=""
      appearanceSaving={false} onAppearanceChange={vi.fn()} />,
  );

  const group = screen.getByRole("group", { name: "Flow Bar position" });
  expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["Bottom", "Top", "Left", "Right"]);
  expect(within(group).getByRole("button", { name: "Top" }).getAttribute("aria-pressed")).toBe("true");
  await user.click(within(group).getByRole("button", { name: "Left" }));

  expect(onSaveFlowBarEdge).toHaveBeenCalledWith("left");
  expect(onNativeSnapshotChanged).toHaveBeenCalledWith(expect.objectContaining({ flow_bar_edge: "left" }));
});

it("shows one grouped model picker in Settings Models", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const user = userEvent.setup();
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn().mockResolvedValue(undefined)}
      dictationCapabilities={null} capabilitiesError="" onRetryCapabilities={vi.fn().mockResolvedValue(undefined)}
      nativeSnapshot={null} onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()}
      onCapabilitiesChanged={vi.fn()} onNativeSnapshotChanged={vi.fn()}
      onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} />,
  );

  await user.click(screen.getByRole("button", { name: "Models" }));

  expect(await screen.findByText("Speech model · Parakeet TDT v3")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Download" })).toHaveLength(1);
  expect(screen.queryByLabelText("Speech profile")).toBeNull();
});

it("keeps Privacy available when dictation preferences fail to load", async () => {
  const user = userEvent.setup();
  const onRetryPreferences = vi.fn();
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={null} preferencesError="Dictation settings could not be loaded."
      onRetryPreferences={onRetryPreferences} dictationCapabilities={null} capabilitiesError="Model status is unavailable."
      onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} />,
  );

  await user.click(screen.getByRole("button", { name: "Privacy" }));
  expect(screen.getByText("Dictation settings could not be loaded.")).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Recording audio" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(onRetryPreferences).toHaveBeenCalledOnce();
});

it("shows preference save failures and keeps the last confirmed switch value", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "updateDictationPreferences").mockRejectedValue(new Error("Disk is read-only."));
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()}
      dictationCapabilities={null} capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} />,
  );
  await user.click(screen.getByRole("button", { name: "Privacy" }));
  const historyToggle = screen.getByRole("switch", { name: /Save dictation history/ }) as HTMLInputElement;
  await user.click(historyToggle);

  expect((await screen.findByRole("alert")).textContent).toContain("Disk is read-only.");
  expect(historyToggle.checked).toBe(true);
});

it("changes the selected microphone through the native settings action", async () => {
  const selectedSnapshot = {
    ...emptyNativeSnapshot,
    audio_devices: [
      { id: "built-in-id", name: "Built-in Microphone" },
      { id: "usb-id", name: "USB Microphone" },
    ],
    selected_audio_device_id: "built-in-id",
  };
  const onSaveAudioDevice = vi.fn().mockResolvedValue(selectedSnapshot);
  const user = userEvent.setup();
  render(
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()}
      nativeSnapshot={selectedSnapshot}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={onSaveAudioDevice}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} />,
  );

  await user.selectOptions(screen.getByRole("combobox", { name: "Microphone" }), "usb-id");

  expect(onSaveAudioDevice).toHaveBeenCalledWith("usb-id");
});

function renderSheet(props: Partial<ComponentProps<typeof SettingsModal>> = {}) {
  return render(
    <>
      <SettingsModal open onClose={vi.fn()} settings={settings}
        preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
        capabilitiesError="" onRetryCapabilities={vi.fn().mockResolvedValue(undefined)} nativeSnapshot={null}
        onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
        onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
        appearanceMode="system" appearanceError=""
        appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)} {...props} />
      <Toasts />
    </>,
  );
}

it("closes with Escape", async () => {
  const onClose = vi.fn();
  renderSheet({ onClose });
  await userEvent.setup().keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledOnce();
});

it("traps Tab inside the sheet and returns focus to the opener on close", async () => {
  const user = userEvent.setup();
  const opener = render(<button type="button">Open settings</button>);
  (screen.getByRole("button", { name: "Open settings" }) as HTMLButtonElement).focus();
  const view = renderSheet();
  const dialog = screen.getByRole("dialog", { name: "Settings" });
  expect(dialog.contains(document.activeElement)).toBe(true);

  for (let index = 0; index < 40; index += 1) {
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  await user.tab({ shift: true });
  expect(dialog.contains(document.activeElement)).toBe(true);

  view.rerender(<></>);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open settings" }));
  opener.unmount();
});

it("shows permission status only from the native snapshot, in plain words", async () => {
  const user = userEvent.setup();
  renderSheet({
    nativeSnapshot: {
      ...emptyNativeSnapshot,
      permissions: { microphone: "not_determined", accessibility: "denied", input_monitoring: "restricted" },
    },
  });
  await user.click(screen.getByRole("button", { name: "Permissions" }));

  const row = (name: string) => screen.getByText(name).closest(".list-row") as HTMLElement;
  expect(row("Microphone").textContent).toContain("Not requested yet");
  expect(within(row("Microphone")).getByRole("button", { name: "Allow Microphone" })).toBeTruthy();
  expect(row("Accessibility").textContent).toContain("Not allowed");
  expect(row("Input Monitoring").textContent).toContain("Restricted by macOS");
  expect(within(row("Input Monitoring")).getByRole("button", { name: "Allow Input Monitoring" })).toBeTruthy();
  expect(row("Shortcut").textContent).toContain("Active");
  expect(screen.getByText("Status comes directly from macOS.")).toBeTruthy();
});

it("maps granted, not needed and unavailable permission states", async () => {
  const user = userEvent.setup();
  renderSheet({
    nativeSnapshot: {
      ...emptyNativeSnapshot,
      permissions: { microphone: "granted", accessibility: "unavailable", input_monitoring: "not_required" },
    },
  });
  await user.click(screen.getByRole("button", { name: "Permissions" }));

  const row = (name: string) => screen.getByText(name).closest(".list-row") as HTMLElement;
  expect(row("Microphone").textContent).toContain("Allowed");
  expect(row("Accessibility").textContent).toContain("Unavailable");
  expect(row("Input Monitoring").textContent).toContain("Not needed");
});

it.each([[false, "Try again", "retryShortcuts"], [true, "Check again", "snapshot"]] as const)(
  "has one button for the shortcut (running: %s): %s", async (running, label, call) => {
    const snapshot = {
      ...emptyNativeSnapshot,
      permissions: { ...emptyNativeSnapshot.permissions, input_monitoring: "granted" as const },
      shortcuts: { ...emptyNativeSnapshot.shortcuts, running },
    };
    const asked = vi.spyOn(nativeBridge, call).mockResolvedValue(snapshot);
    const user = userEvent.setup();
    renderSheet({ nativeSnapshot: snapshot });
    await user.click(screen.getByRole("button", { name: "Permissions" }));

    const row = (name: string) => screen.getByText(name).closest(".list-row") as HTMLElement;
    expect(within(row("Shortcut")).getAllByRole("button").map((button) => button.textContent)).toEqual([label]);
    await user.click(within(row("Shortcut")).getByRole("button"));
    expect(asked).toHaveBeenCalledOnce();
    expect(row("Shortcut").textContent).toContain("checked just now");
    expect(row("Input Monitoring").textContent?.match(/Allowed/g)).toHaveLength(1);
  });

it("keeps only appearance, Flow Bar, microphone, output folder and the name in General", () => {
  renderSheet({ nativeSnapshot: emptyNativeSnapshot, onSaveFlowBarEdge: vi.fn() });
  for (const name of ["Output folder", "Appearance", "Flow Bar position", "Microphone", "Your name"]) {
    expect(screen.getByText(name, { selector: ".list-title, label.list-title" })).toBeTruthy();
  }
  for (const gone of ["Dictation language", "Shortcut", "Setup guide"]) expect(screen.queryByText(gone)).toBeNull();
});

it("asks before recording audio is deleted, and saves only after a yes", async () => {
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, audio_retention: "30d" });
  const onSettingsSaved = vi.fn();
  const user = userEvent.setup();
  renderSheet({ onSettingsSaved });
  await user.click(screen.getByRole("button", { name: "Privacy" }));
  expect(screen.getByText("This affects audio only. Parello keeps the transcript.")).toBeTruthy();
  const select = document.getElementById("audio-retention") as HTMLSelectElement;
  await user.selectOptions(select, "Delete after 30 days");
  const question = screen.getByRole("dialog", { name: "Delete recording audio automatically?" });
  await user.click(within(question).getByRole("button", { name: "Cancel" }));
  expect(save).not.toHaveBeenCalled();
  expect(select.value).toBe("keep");
  await user.selectOptions(select, "Delete after 30 days");
  await user.click(screen.getByRole("button", { name: "Delete automatically" }));
  expect(save).toHaveBeenCalledExactlyOnceWith({ audio_retention: "30d" });
  expect(screen.queryByRole("dialog", { name: "Delete recording audio automatically?" })).toBeNull();
  expect(onSettingsSaved).toHaveBeenCalledWith({ ...settings, audio_retention: "30d" });
});

it("asks again when audio will be deleted sooner", async () => {
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, audio_retention: "after_final" });
  const user = userEvent.setup();
  renderSheet({ settings: { ...settings, audio_retention: "30d" } });
  await user.click(screen.getByRole("button", { name: "Privacy" }));
  const select = document.getElementById("audio-retention") as HTMLSelectElement;
  await user.selectOptions(select, "Delete when the final transcript is ready");
  const question = screen.getByRole("dialog", { name: "Delete recording audio sooner?" });
  expect(question.textContent).toContain("as soon as its transcript is final, instead of 30 days later.");
  expect(question.textContent).toContain("Recordings that already have a final transcript lose their audio now, except where adding speaker labels failed or is still waiting. Speaker labels can’t be added without the audio.");
  await user.click(within(question).getByRole("button", { name: "Cancel" }));
  expect(save).not.toHaveBeenCalled();
  expect(select.value).toBe("30d");
  await user.selectOptions(select, "Delete when the final transcript is ready");
  await user.click(screen.getByRole("button", { name: "Delete sooner" }));
  expect(save).toHaveBeenCalledExactlyOnceWith({ audio_retention: "after_final" });
});

it.each([["30d", "Keep"], ["after_final", "Delete after 30 days"], ["after_final", "Keep"]] as const)(
  "does not ask when audio is kept longer (%s to %s)", async (audio_retention, choice) => {
    const save = vi.spyOn(api, "updateSettings").mockResolvedValue(settings);
    const user = userEvent.setup();
    renderSheet({ settings: { ...settings, audio_retention } });
    await user.click(screen.getByRole("button", { name: "Privacy" }));
    await user.selectOptions(document.getElementById("audio-retention")!, choice);
    expect(save).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: /^Delete recording audio/ })).toBeNull();
  });

it("forgets the question about audio when Settings closes", async () => {
  const user = userEvent.setup();
  const sheet = (open: boolean) => (
    <SettingsModal open={open} onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn()}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn()} />
  );
  const { rerender } = render(sheet(true));
  await user.click(screen.getByRole("button", { name: "Privacy" }));
  await user.selectOptions(document.getElementById("audio-retention")!, "Delete after 30 days");
  expect(screen.getByRole("dialog", { name: /^Delete recording audio/ })).toBeTruthy();
  rerender(sheet(false));
  rerender(sheet(true));
  expect(screen.queryByRole("dialog", { name: /^Delete recording audio/ })).toBeNull();
});

it("saves what happens when a recording goes quiet", async () => {
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, quiet_stop: "ask" });
  const user = userEvent.setup();
  renderSheet({});
  expect(screen.getByText("When nobody speaks for 2 minutes, neither you nor the others.")).toBeTruthy();
  const select = screen.getByRole("combobox", { name: "When a recording goes quiet" }) as HTMLSelectElement;
  expect(select.value).toBe("stop");
  await user.selectOptions(select, "Warn only");
  expect(save).toHaveBeenCalledWith({ quiet_stop: "ask" });
});

it("checks for updates on request and saves the daily-check switch", async () => {
  const user = userEvent.setup();
  let enabled = false;
  const postMessage = vi.fn(async (message: { type: string; enabled?: boolean }) => {
    if (message.type === "update.check") return { status: "started" };
    if (message.enabled !== undefined) enabled = message.enabled;
    return { configured: true, enabled };
  });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { parello: { postMessage } } } });
  renderSheet({ initialSection: "version", nativeSnapshot: { ...emptyNativeSnapshot, app_version: "0.1.0", app_build: "7" } });
  expect(screen.getByText("Version 0.1.0 · Build 7")).toBeTruthy();

  const daily = await screen.findByRole("switch", { name: "Check for updates once a day" }) as HTMLInputElement;
  expect(daily.checked).toBe(false);  // off until the user asks for it
  await user.click(daily);
  expect(postMessage).toHaveBeenCalledWith({ type: "update.auto", enabled: true });
  await waitFor(() => expect(daily.checked).toBe(true));

  await user.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(postMessage).toHaveBeenCalledWith({ type: "update.check" });
});

it("says so when this build cannot update itself", async () => {
  const user = userEvent.setup();
  const postMessage = vi.fn(async (message: { type: string }) =>
    message.type === "update.check" ? { status: "unconfigured" } : { configured: false, enabled: false });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { parello: { postMessage } } } });
  renderSheet({ initialSection: "version", nativeSnapshot: { ...emptyNativeSnapshot, app_version: "0.1.0", app_build: "0.1.0" } });
  expect(screen.getByText("Version 0.1.0")).toBeTruthy();
  expect(await screen.findByText("Update checks aren’t set up for this build.")).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "Check for updates once a day" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(screen.getByText("Update checks aren’t set up for this build.")).toBeTruthy();
});

it("saves the privacy and cleanup switches through the existing preference call", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const update = vi.spyOn(api, "updateDictationPreferences").mockResolvedValue({ ...preferences, history_enabled: false });
  const user = userEvent.setup();
  renderSheet();

  await user.click(screen.getByRole("button", { name: "Privacy" }));
  expect(screen.getByText("Never kept")).toBeTruthy();
  expect(screen.getByText("On this Mac")).toBeTruthy();
  await user.click(screen.getByRole("switch", { name: "Save dictation history" }));
  expect(update).toHaveBeenCalledWith({ history_enabled: false });

  update.mockResolvedValue({ ...preferences, cleanup_mode: "off", cleanup_enabled: false });
  await user.click(screen.getByRole("button", { name: "Models" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Dictation cleanup" }), "off");
  expect(update).toHaveBeenCalledWith({ cleanup_mode: "off" });
});

it("promises a daily check only when it is on", async () => {
  vi.spyOn(nativeBridge, "autoUpdate").mockImplementation(async (enabled = false) => ({ configured: true, enabled }));
  const user = userEvent.setup();
  renderSheet({ initialSection: "version" });
  expect(await screen.findByText(/only when you ask/)).toBeTruthy();
  await user.click(await screen.findByRole("switch", { name: "Check for updates once a day" }));
  expect(await screen.findByText("Parello checks for updates once a day.")).toBeTruthy();
});

it("lets the user change the name used in the greeting", async () => {
  vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, display_name: "Ada" });
  const user = userEvent.setup();
  renderSheet();
  await user.type(screen.getByRole("textbox", { name: "Your name" }), "Ada");
  await user.tab();
  expect(api.updateSettings).toHaveBeenCalledExactlyOnceWith({ display_name: "Ada" });
});

it("saves the name once on Enter then blur, and allows an empty one", async () => {
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, display_name: "" });
  const user = userEvent.setup();
  const onSettingsSaved = vi.fn();
  renderSheet({ settings: { ...settings, display_name: "Ada" }, onSettingsSaved });
  const field = screen.getByRole("textbox", { name: "Your name" });
  await user.click(field);
  await user.tab();
  expect(save).not.toHaveBeenCalled(); // nothing was changed
  await user.clear(field);
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.blur(field);
  expect(save).toHaveBeenCalledExactlyOnceWith({ display_name: "" });
  await waitFor(() => expect(onSettingsSaved).toHaveBeenCalledWith({ ...settings, display_name: "" }));
});

it("saves a typed name when the sheet is closed from the keyboard", async () => {
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, display_name: "Ada" });
  const user = userEvent.setup();
  renderSheet();
  await user.type(screen.getByRole("textbox", { name: "Your name" }), "Ada{Escape}");
  expect(save).toHaveBeenCalledExactlyOnceWith({ display_name: "Ada" });
});

it("goes back to the stored value when a setting cannot be saved", async () => {
  vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("Disk is read-only."));
  const user = userEvent.setup();
  renderSheet({ settings: { ...settings, display_name: "Ada" } });
  const field = screen.getByRole("textbox", { name: "Your name" }) as HTMLInputElement;
  await user.type(field, " Lovelace{Enter}");
  expect((await screen.findByRole("alert")).textContent).toContain("Disk is read-only.");
  expect(field.value).toBe("Ada");
  const quiet = screen.getByRole("combobox", { name: "When a recording goes quiet" }) as HTMLSelectElement;
  await user.selectOptions(quiet, "Do nothing");
  await waitFor(() => expect(screen.getAllByText("Disk is read-only.")).toHaveLength(2));
  expect(quiet.value).toBe("stop");
});

it("says when the output folder is gone and offers another", async () => {
  vi.spyOn(nativeBridge, "chooseOutputFolder").mockResolvedValue({ path: "/Users/ada/Notes" });
  const save = vi.spyOn(api, "updateSettings").mockResolvedValue({ ...settings, output_folder: "/Users/ada/Notes" });
  const user = userEvent.setup();
  const gone = { ...settings, output_folder: "/Users/ada/Gone", output_folder_missing: true };
  renderSheet({ settings: gone });
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Output folder not found");
  expect(alert.textContent).toContain("/Users/ada/Gone was moved or deleted.");
  expect(screen.getByRole("button", { name: "Use default" })).toBeTruthy();
  await user.click(within(alert).getByRole("button", { name: "Choose folder…" }));
  expect(save).toHaveBeenCalledWith({ output_folder: "/Users/ada/Notes" });
  expect(await screen.findByText("New transcripts go to /Users/ada/Notes")).toBeTruthy();
});

it("says that the drive of a missing output folder may not be connected", () => {
  renderSheet({ settings: { ...settings, output_folder: "/Volumes/Archive/Notes", output_folder_missing: true } });
  expect(screen.getByRole("alert").textContent).toContain("/Volumes/Archive/Notes can’t be found. Its drive may not be connected.");
});

it("marks Accessibility as an error only while it is not allowed", async () => {
  const open = vi.spyOn(nativeBridge, "openSettings").mockResolvedValue({ opened: true });
  const user = userEvent.setup();
  const row = () => screen.getByText("Accessibility").closest(".list-row") as HTMLElement;
  renderSheet({ initialSection: "permissions", nativeSnapshot: emptyNativeSnapshot });
  expect(row().querySelector(".pill--error")?.textContent).toBe("Not allowed");
  expect(row().textContent).toContain("Needed to type dictated text into other apps.");
  await user.click(within(row()).getByRole("button", { name: "Open System Settings" }));
  expect(open).toHaveBeenCalledWith("accessibility");
  cleanup();
  renderSheet({ initialSection: "permissions", nativeSnapshot: {
    ...emptyNativeSnapshot, permissions: { ...emptyNativeSnapshot.permissions, accessibility: "granted" } } });
  expect(row().querySelector(".pill--error")).toBeNull();
  expect(row().textContent).toContain("Allowed · Parello can type into other apps");
  cleanup();
  renderSheet({ initialSection: "permissions", nativeSnapshot: null });
  expect(row().textContent).not.toContain("Parello can type");
  cleanup();
  renderSheet({ initialSection: "permissions", nativeSnapshot: {
    ...emptyNativeSnapshot, permissions: { ...emptyNativeSnapshot.permissions, accessibility: "granted" } } });
  expect(within(row()).getByRole("button", { name: "Open System Settings" })).toBeTruthy();
});

it("warns in Models when the speech model may not know the dictation language", async () => {
  vi.spyOn(api, "getModels").mockResolvedValue(overview());
  const stt = { status: "ready", backend: "parakeet", model: "p", cached: true, profile: "fast", language: "ja",
    language_compatible: false, partials: false, error: null } as const;
  const cleanupModel = { status: "ready", model: "m", size_bytes: null, context_length: null, error: null,
    latency_profile: null, memory_profile: null } as const;
  const warning = /may not support your dictation language/;
  renderSheet({ initialSection: "models", dictationCapabilities: { stt, cleanup: cleanupModel } });
  expect(await screen.findByText(warning)).toBeTruthy();
  cleanup();
  renderSheet({ initialSection: "models", dictationCapabilities: { stt: { ...stt, language_compatible: true }, cleanup: cleanupModel } });
  await screen.findByText(/Needed to write down meetings/);
  expect(screen.queryByText(warning)).toBeNull();
});

it("says what a microphone refresh found", async () => {
  vi.spyOn(nativeBridge, "snapshot").mockResolvedValue({ ...emptyNativeSnapshot, audio_devices: [{ id: "a", name: "A" }] });
  const user = userEvent.setup();
  renderSheet({ nativeSnapshot: emptyNativeSnapshot });
  await user.click(screen.getByRole("button", { name: "Refresh microphones" }));
  expect(await screen.findByText("Found 1 microphone")).toBeTruthy();
});

it("puts the keyboard on the section it was opened at", async () => {
  renderSheet({ initialSection: "models" });
  expect(document.activeElement).toBe(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "Models" }));
});

it("starts the tour from General, and not while a recording runs", async () => {
  const onStartTour = vi.fn();
  const user = userEvent.setup();
  const sheet = (start?: () => void) => (
    <SettingsModal open onClose={vi.fn()} settings={settings}
      preferences={preferences} preferencesError="" onRetryPreferences={vi.fn()} dictationCapabilities={null}
      capabilitiesError="" onRetryCapabilities={vi.fn()} nativeSnapshot={null}
      onSettingsSaved={vi.fn()} onPreferencesChanged={vi.fn()} onCapabilitiesChanged={vi.fn()}
      onNativeSnapshotChanged={vi.fn()} onSaveAudioDevice={vi.fn().mockResolvedValue(emptyNativeSnapshot)}
      appearanceMode="system" appearanceError="" appearanceSaving={false} onAppearanceChange={vi.fn().mockResolvedValue(undefined)}
      onStartTour={start} />
  );
  const view = render(sheet(onStartTour));
  await user.click(screen.getByRole("button", { name: "Start the tour" }));
  expect(onStartTour).toHaveBeenCalledOnce();
  view.rerender(sheet());
  const off = screen.getByRole("button", { name: "Start the tour" }) as HTMLButtonElement;
  expect(off.disabled).toBe(true);
  expect(off.title).toBe("Available when no recording is running.");
});
