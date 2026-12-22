import { cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api } from "../api";
import type { Capabilities, Job, Settings } from "../types";
import { MeetingActions } from "./MeetingActions";

vi.mock("../api", () => ({ api: { updateSettings: vi.fn(), upload: vi.fn() } }));

const caps = {
  asr_backend: "parakeet", asr_model: "parakeet", asr_cached: true, diarization_available: true,
  languages: [{ code: "auto", label: "Detect" }, { code: "en", label: "English" }, { code: "de", label: "German" }],
  audio_extensions: [".wav", ".m4a"], live: { available: true, cached: true, error: null, model: "parakeet" },
} as unknown as Capabilities;
const settings = { mode: "both", language: "en", live_language: "auto" } as unknown as Settings;

const props = {
  caps, settings, recording: false, onRecord: vi.fn(), onUploaded: vi.fn(), onOpenSettings: vi.fn(),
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
  expect(zone().textContent).toBe("Click to upload or drop a file here");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("hides a rejected file while recording", () => {
  const { rerender } = render(<MeetingActions {...props} />);
  pick("Q4 plan.pages");
  rerender(<MeetingActions {...props} recording />);
  expect(zone().textContent).toBe("Stop the recording to add a file");
  expect(zone().className).not.toContain("is-invalid");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("uploads the good files when one of several is bad", async () => {
  render(<MeetingActions {...props} />);
  fireEvent.drop(zone(), { dataTransfer: { files: [file("a.wav"), file("notes.pages"), file("b.m4a")] } });
  await waitFor(() => expect(api.upload).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.upload).mock.calls.map(([sent]) => (sent as File).name)).toEqual(["a.wav", "b.m4a"]);
  expect(zone().textContent).toContain("“notes.pages” can’t be transcribed");
});

it("keeps a drop during a recording from replacing the page, and uploads nothing", () => {
  render(<MeetingActions {...props} recording liveCard={<p>live card</p>} recordingSources={["system"]} />);
  expect(screen.getByText("live card")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start recording" })).toBeNull();
  // A disabled button gets no drag events, and the web view would then open the dropped file.
  expect(zone().disabled).toBe(false);
  expect(zone().getAttribute("aria-disabled")).toBe("true");
  const over = createEvent.dragOver(zone());
  fireEvent(zone(), over);
  const drop = createEvent.drop(zone(), { dataTransfer: { files: [file("a.wav")] } });
  fireEvent(zone(), drop);
  expect([over.defaultPrevented, drop.defaultPrevented]).toEqual([true, true]);
  expect(api.upload).not.toHaveBeenCalled();
  expect(select("Audio source").value).toBe("system");
  expect(select("Audio source").disabled).toBe(true);
});

it("points to Settings when a model is not ready", async () => {
  render(<MeetingActions {...props} caps={{ ...caps, asr_cached: false }} />);
  expect(screen.getByRole("alert").textContent).toContain("The final transcript model is not ready on this Mac.");
  await userEvent.setup().click(screen.getByRole("button", { name: "Open Settings" }));
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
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
