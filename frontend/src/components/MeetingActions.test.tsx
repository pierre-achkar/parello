import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "../api";
import { hasNativeBridge, nativeBridge } from "../dictation/nativeBridge";
import type { Capabilities, Job, Settings } from "../types";
import { MeetingActions } from "./MeetingActions";

vi.mock("../api", () => ({ api: { updateSettings: vi.fn(), upload: vi.fn() } }));
vi.mock("../dictation/nativeBridge", () => ({ hasNativeBridge: vi.fn(), nativeBridge: { callIsRunning: vi.fn() } }));

const caps = {
  asr_backend: "parakeet", asr_model: "parakeet", asr_cached: true, diarization_available: true,
  languages: [{ code: "auto", label: "Detect" }, { code: "en", label: "English" }, { code: "de", label: "German" }],
  audio_extensions: [".wav", ".m4a"], live: { available: true, cached: true, error: null, model: "parakeet" },
} as unknown as Capabilities;
const settings = { mode: "both", language: "en", live_language: "auto" } as unknown as Settings;

const props = {
  caps, settings, recording: false, onRecord: vi.fn(), onUploaded: vi.fn(), onOpenSettings: vi.fn(), onFinishSetup: vi.fn(),
  onOpenSystemSettings: vi.fn(), onSettingsChange: vi.fn(),
};
const select = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
const picker = () => document.querySelector("input[type=file]") as HTMLInputElement;
const file = (name: string) => new File(["x"], name);
const pick = (...names: string[]) => fireEvent.change(picker(), { target: { files: names.map(file) } });
const zone = () => document.querySelector(".tnew__drop") as HTMLButtonElement;

beforeEach(() => { vi.mocked(api.upload).mockResolvedValue({} as never); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("has one language control that shows the recording language and saves both", async () => {
  vi.mocked(api.updateSettings).mockResolvedValue({ ...settings, language: "de", live_language: "de" });
  render(<MeetingActions {...props} />);
  expect(select("Language").value).toBe("auto");
  expect(api.updateSettings).not.toHaveBeenCalled();
  await userEvent.setup().selectOptions(select("Language"), "de");
  expect(api.updateSettings).toHaveBeenCalledWith({ live_language: "de", language: "de" });
  await waitFor(() => expect(props.onSettingsChange).toHaveBeenCalled());
});

it("replaces Start recording with an alert only when the denied microphone is needed", async () => {
  const user = userEvent.setup();
  render(<MeetingActions {...props} microphoneDenied />);
  expect(screen.getByRole("alert").textContent).toContain("Parello can’t hear you");
  expect(screen.queryByRole("button", { name: "Start recording" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Open System Settings" }));
  expect(props.onOpenSystemSettings).toHaveBeenCalledOnce();

  await user.selectOptions(select("Audio source"), "both");
  expect(screen.getByRole("alert")).toBeTruthy();
  await user.selectOptions(select("Audio source"), "system");
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Start recording" }));
  expect(props.onRecord).toHaveBeenCalledWith(["system"]);
});

it("brings the microphone alert back instead of recording nothing after Not now", async () => {
  const user = userEvent.setup();
  render(<MeetingActions {...props} microphoneDenied />);
  await user.click(screen.getByRole("button", { name: "Not now" }));
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Start recording" }));
  expect(screen.getByRole("alert").textContent).toContain("Parello can’t hear you");
  expect(props.onRecord).not.toHaveBeenCalled();
});

it("names a file it cannot transcribe until the next valid one", async () => {
  render(<MeetingActions {...props} />);
  pick("Q4 plan.pages");
  expect(zone().textContent).toBe("“Q4 plan.pages” can’t be transcribed. Click to try another file");
  expect(zone().className).toContain("is-invalid");
  expect(screen.getByRole("alert").textContent)
    .toBe("Use an audio or video file, for example m4a, mp3, wav, mp4 or mov.");
  expect(api.upload).not.toHaveBeenCalled();
  pick("call.m4a");
  await waitFor(() => expect(props.onUploaded).toHaveBeenCalled());
  expect(zone().textContent).toBe("Choose a file or drop it here");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps a drop it cannot use from replacing the page, and uploads nothing", () => {
  render(<MeetingActions {...props} caps={{ ...caps, asr_cached: false }} />);
  // A disabled button gets no drag events, and the web view would then open the dropped file.
  expect(zone().disabled).toBe(false);
  expect(zone().getAttribute("aria-disabled")).toBe("true");
  const drop = createEvent.drop(zone(), { dataTransfer: { files: [file("a.wav")] } });
  fireEvent(zone(), drop);
  expect(drop.defaultPrevented).toBe(true);
  expect(api.upload).not.toHaveBeenCalled();
});

it("uploads the good files when one of several is bad", async () => {
  render(<MeetingActions {...props} />);
  fireEvent.drop(zone(), { dataTransfer: { files: [file("a.wav"), file("notes.pages"), file("b.m4a")] } });
  await waitFor(() => expect(api.upload).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.upload).mock.calls.map(([sent]) => (sent as File).name)).toEqual(["a.wav", "b.m4a"]);
  expect(zone().textContent).toContain("“notes.pages” can’t be transcribed");
});

it("shows only the running recording, then both cards again", () => {
  const { rerender } = render(<MeetingActions {...props} recording liveCard={<p>live card</p>} />);
  expect(screen.getByText("live card")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start recording" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Import audio" })).toBeNull();
  expect(screen.queryByLabelText("Audio source")).toBeNull();
  rerender(<MeetingActions {...props} />);
  expect(screen.getByRole("button", { name: "Start recording" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Import audio" })).toBeTruthy();
});

it("offers one button to finish speech setup when the speech model is missing", async () => {
  render(<MeetingActions {...props} caps={{ ...caps, asr_cached: false, live: { ...caps.live, cached: false } }} />);
  expect(screen.getAllByRole("status")).toHaveLength(1);
  expect(screen.getByRole("status").textContent).toContain("Parello needs its speech model first");
  expect(screen.getByRole("status").textContent).toContain("Without it Parello can’t write down your meetings.");
  await userEvent.setup().click(screen.getByRole("button", { name: "Finish speech setup" }));
  expect(props.onFinishSetup).toHaveBeenCalledOnce();
});

it("sends a blocked transcription to Models", async () => {
  render(<MeetingActions {...props} caps={{ ...caps, asr_backend: null }} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Open Models" }));
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
});

it("says which file could not be added, and where to get speaker labels", async () => {
  vi.mocked(api.upload).mockRejectedValueOnce(new Error("The disk is full."));
  render(<MeetingActions {...props} />);
  pick("a.wav");
  expect((await screen.findByRole("alert")).textContent).toBe("a.wav could not be added: The disk is full.");
  cleanup();
  vi.mocked(api.upload).mockResolvedValue({ id: "a" } as Job);
  render(<MeetingActions {...props} caps={{ ...caps, diarization_available: false }} />);
  pick("a.wav");
  expect(await screen.findByText("File added to Transcribe, without speaker labels. You can download them in Settings › Models.")).toBeTruthy();
});

it("explains system audio, and why live recording is not there", () => {
  const { rerender } = render(<MeetingActions {...props} settings={{ ...settings, meeting_sources: ["system"] }} />);
  expect(screen.getByText("System audio is everything your Mac plays, such as the other side of a call. macOS may ask you to allow it.")).toBeTruthy();
  rerender(<MeetingActions {...props} caps={null} />);
  expect(screen.getByText("Getting ready…")).toBeTruthy();
  rerender(<MeetingActions {...props} caps={{ ...caps, live: { ...caps.live, available: false } }} />);
  expect(screen.getByText("Speech recognition isn’t available in this installation. Reinstall Parello.")).toBeTruthy();
});

it("takes the upload message away once every added file is finished", async () => {
  vi.mocked(api.upload).mockResolvedValueOnce({ id: "a" } as Job).mockResolvedValueOnce({ id: "b" } as Job);
  const jobs = (a: string, b: string) => [{ id: "a", status: a }, { id: "b", status: b }] as Job[];
  const { rerender } = render(<MeetingActions {...props} jobs={[]} />);
  pick("a.wav", "b.wav");
  await screen.findByText("Files added to Transcribe.");
  rerender(<MeetingActions {...props} jobs={jobs("done", "running")} />);
  expect(screen.getByText("Files added to Transcribe.")).toBeTruthy();
  rerender(<MeetingActions {...props} jobs={jobs("done", "failed")} />);
  expect(screen.queryByText("Files added to Transcribe.")).toBeNull();
  rerender(<MeetingActions {...props} jobs={[]} />);
  expect(screen.queryByText("Files added to Transcribe.")).toBeNull();
});

it("shows the saved choice of what to record from, and records it", async () => {
  render(<MeetingActions {...props} settings={{ ...settings, meeting_sources: ["microphone", "system"] }} />);
  expect(select("Audio source").value).toBe("both");
  await userEvent.setup().click(screen.getByRole("button", { name: "Start recording" }));
  expect(props.onRecord).toHaveBeenCalledWith(["microphone", "system"]);
});

it("saves a new choice of what to record from at once", async () => {
  const saved: Settings = { ...settings, meeting_sources: ["system"] };
  vi.mocked(api.updateSettings).mockResolvedValue(saved);
  render(<MeetingActions {...props} />);
  await userEvent.setup().selectOptions(select("Audio source"), "system");
  expect(api.updateSettings).toHaveBeenCalledWith({ meeting_sources: ["system"] });
  await waitFor(() => expect(props.onSettingsChange).toHaveBeenCalledWith(saved));
  expect(select("Audio source").value).toBe("system");
});

it("keeps a new choice for this visit when it cannot be saved", async () => {
  vi.mocked(api.updateSettings).mockRejectedValue(new Error("offline"));
  const user = userEvent.setup();
  render(<MeetingActions {...props} />);
  await user.selectOptions(select("Audio source"), "both");
  expect(select("Audio source").value).toBe("both");
  await user.click(screen.getByRole("button", { name: "Start recording" }));
  expect(props.onRecord).toHaveBeenCalledWith(["microphone", "system"]);
});

const onACall = (active = true) => {
  vi.mocked(hasNativeBridge).mockReturnValue(true);
  vi.mocked(nativeBridge.callIsRunning).mockResolvedValue({ active });
};
const offer = () => screen.queryByRole("button", { name: "Record both" });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

it("offers to record both sides of a call, without saving that choice", async () => {
  onACall();
  render(<MeetingActions {...props} />);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Record both" }));
  expect(screen.getByText("Looks like you’re on a call. Record both sides?")).toBeTruthy();
  expect(props.onRecord).toHaveBeenCalledWith(["microphone", "system"]);
  expect(api.updateSettings).not.toHaveBeenCalled();
  expect(select("Audio source").value).toBe("microphone");
});

it.each([
  ["there is no call", {}, false],
  ["both sides are chosen already", { settings: { ...settings, meeting_sources: ["microphone", "system"] } as Settings }, true],
  ["the suggestion is switched off", { settings: { ...settings, meeting_suggestion: false } as Settings }, true],
  ["the microphone is denied", { microphoneDenied: true }, true],
  ["a model is missing", { caps: { ...caps, live: { ...caps.live, cached: false } } as Capabilities }, true],
  ["a recording runs", { recording: true }, true],
])("offers nothing when %s", async (_, over, active) => {
  onACall(active);
  render(<MeetingActions {...props} {...over} />);
  await settle();
  expect(offer()).toBeNull();
});
