import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SpeechSetup } from "../hooks/useSpeechSetup";
import { KEEP_RUNNING } from "../models/preparationState";
import { snap } from "./snapshotFixture";
import { Onboarding, type OnboardingProps } from "./Onboarding";

const speech = (patch = {}) => ({ option: { label: "Parakeet TDT v3", size_label: "2.5 GB", runtime_available: true },
  ready: false, busy: false, acting: false, retry: false, fraction: null, status: "", statusError: "", error: "", cancel: null,
  speakers: { status: "missing" }, speakerRequest: false, reload: vi.fn(), download: vi.fn(async () => {}),
  downloadSpeakers: vi.fn(async () => {}), ...patch }) as unknown as SpeechSetup;
const localAi = { model: "m", title: "Local AI model · 3.3 GB", installed: false, installing: false, canPick: true,
  include: false, setInclude: vi.fn(), start: vi.fn(async () => {}), status: "", why: "" } as unknown as OnboardingProps["localAi"];

function setup(patch: Partial<OnboardingProps> = {}) {
  const props: OnboardingProps = { speech: speech({ ready: true }), localAi, snapshot: snap(), name: "", onSaveName: vi.fn(async () => {}),
    onRequestMicrophone: vi.fn(async () => {}), onRequestInputMonitoring: vi.fn(async () => {}), onOpenSystemSettings: vi.fn(async () => {}),
    onRefreshSnapshot: vi.fn(async () => {}), onArmPractice: vi.fn(async () => {}), onDisarmPractice: vi.fn(async () => {}),
    onPracticeScope: vi.fn(async () => {}), onFinish: vi.fn(), ...patch };
  const view = render(<Onboarding {...props} />);
  return { props, user: userEvent.setup(), update: (next: Partial<OnboardingProps>) => view.rerender(<Onboarding {...props} {...next} />) };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const heading = (name: string) => screen.getByRole("heading", { name });
const step = (n: number) => sessionStorage.setItem("parello.onboarding", String(n));
beforeEach(() => sessionStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("downloads the speech model only when Download is pressed, and keeps Continue off until it is ready", async () => {
  const { props, user, update } = setup({ speech: speech() });
  await user.click(button("Let’s get started"));
  expect(props.speech.download).not.toHaveBeenCalled();
  expect(button("Set up later")).toBeTruthy();
  await user.click(button("Download speech model · 2.5 GB"));
  expect(props.speech.download).toHaveBeenCalledOnce();
  update({ speech: speech({ busy: true, fraction: 0.4 }) });
  expect(button("Downloading…").disabled).toBe(true);
  update({ speech: speech({ ready: true }) });
  expect(button("Continue").disabled).toBe(false);
});
it("offers Retry and Set up later when the download fails, so nobody is stuck", async () => {
  step(2);
  const { user } = setup({ speech: speech({ retry: true, error: "The network connection was lost." }) });
  expect(screen.getByRole("alert").textContent).toContain("The network connection was lost.");
  expect(button("Retry download").disabled).toBe(false);
  await user.click(button("Set up later"));
  expect(screen.getByRole("heading", { name: "Let me hear you" })).toBeTruthy();
});
it("ticks a permission only when macOS says it is granted", async () => {
  step(3);
  const { user, update } = setup({ snapshot: snap({ microphone: "denied" }) });
  await user.click(button("Open System Settings"));
  expect(screen.getByText("Waiting for macOS…")).toBeTruthy();
  expect(button("Continue").disabled).toBe(true);
  update({ snapshot: snap() });
  expect(button("Continue").disabled).toBe(false);
});
it("asks for Input Monitoring only when the shortcut needs it", () => {
  step(3);
  const running = snap({ input_monitoring: "denied" });
  const { update } = setup({ snapshot: running });
  expect(screen.queryByText("Input Monitoring")).toBeNull();
  update({ snapshot: { ...running, shortcuts: { ...running.shortcuts, running: false } } });
  expect(screen.getByText("Input Monitoring")).toBeTruthy();
});
it("says not to quit while any model downloads", () => {
  step(2);
  const { update } = setup({ speech: speech() });
  expect(screen.queryByText(KEEP_RUNNING)).toBeNull();
  for (const patch of [{ speech: speech({ busy: true }) }, { speech: speech({ speakers: { status: "downloading" } }) },
    { speech: speech(), localAi: { ...localAi, installing: true } }]) {
    update(patch);
    expect(screen.getByText(KEEP_RUNNING)).toBeTruthy();
  }
});
it("can go on while the model still downloads", async () => {
  step(2);
  const { user } = setup({ speech: speech({ busy: true, fraction: 0.1 }) });
  await user.click(button("Continue in the background"));
  expect(screen.getByRole("heading", { name: "Let me hear you" })).toBeTruthy();
});
it("goes from Skip dictation straight to the name step", async () => {
  step(3);
  const { user } = setup({ snapshot: snap({ microphone: "denied" }) });
  await user.click(button("Skip dictation for now"));
  expect(screen.getByRole("heading", { name: "What should I call you?" })).toBeTruthy();
});
it("saves a trimmed name and greets with it", async () => {
  step(5);
  const { props, user } = setup();
  await user.type(screen.getByRole("textbox", { name: "Your first name" }), " Ada {Enter}");
  expect(props.onSaveName).toHaveBeenCalledExactlyOnceWith("Ada");
  expect(await screen.findByRole("heading", { name: "You’re all set, Ada!" })).toBeTruthy();
});
it("continues where it was when the window reloads", async () => {
  const first = setup();
  await first.user.click(button("Let’s get started"));
  await first.user.click(button("Continue"));
  cleanup();
  setup();
  expect(screen.getByRole("heading", { name: "Let me hear you" })).toBeTruthy();
});
it("opens the app at once with reduced motion, and only once", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  step(6);
  const { props, user } = setup();
  await user.dblClick(button("Open Parello"));
  expect(props.onFinish).toHaveBeenCalledExactlyOnceWith(false);
});
it("offers the tour first, and takes only the first of two clicks", async () => {
  step(6);
  const { props, user } = setup();
  await user.click(button("Show me around"));
  await user.click(button("Open Parello"));
  expect(props.onFinish).toHaveBeenCalledExactlyOnceWith(true);
});
it.each([
  ["everything is ready", {}, ""],
  ["dictation is not set up", { snapshot: snap({ microphone: "denied" }) }, "When you want to dictate, finish the setup on the Dictation screen."],
  ["the speech model still downloads", { speech: speech({ busy: true }) }, "My speech model is still downloading. After that, fn is your dictation shortcut: hold it and talk."],
  ["the speech model still downloads and dictation was skipped", { speech: speech({ busy: true }), snapshot: snap({ microphone: "denied" }) }, "My speech model is still downloading."],
  ["there is no speech model", { speech: speech() }, "I still need my speech model. You can finish speech setup on Home. After that, fn is your dictation shortcut: hold it and talk."],
])("asks to show around when %s", (_, patch, before) => {
  step(6);
  setup(patch);
  expect([...document.querySelectorAll(".on-p")].map((p) => p.textContent)).toEqual([...(before ? [before] : []), "Shall I show you around? It takes less than a minute."]);
});

it.each(["0", "7", "2.5", "x", ""])("starts at the beginning when the stored step is %j", (stored) => {
  sessionStorage.setItem("parello.onboarding", stored);
  setup();
  expect(heading("Hi, I’m Parello.")).toBeTruthy();
});
it("moves focus to the heading of each step and names the step", async () => {
  const { user } = setup();
  await user.click(button("Let’s get started"));
  const title = heading("Teach me to listen");
  expect(document.activeElement).toBe(title);
  expect(document.getElementById(title.getAttribute("aria-describedby")!)!.textContent).toBe("Step 2 of 6");
});

it("starts nothing by itself when the model becomes known after the step opened", async () => {
  const { user, update } = setup({ speech: speech({ option: undefined, speakers: undefined }) });
  await user.click(button("Let’s get started"));
  expect(button("Checking…").disabled).toBe(true);
  const known = speech();
  update({ speech: known });
  update({ speech: known });
  expect(known.download).not.toHaveBeenCalled();
  expect(button("Download speech model · 2.5 GB").disabled).toBe(false);
});
it("warns instead of downloading when space is short, and can look again", async () => {
  const short = speech({ option: { label: "Parakeet TDT v3", size_label: "2.5 GB", runtime_available: true,
    disk_warning: "It needs 2.5 GB, and 1.2 GB is free on this Mac." } });
  const { user, update } = setup({ speech: short });
  await user.click(button("Let’s get started"));
  expect(screen.getByText("Not enough space for the speech model")).toBeTruthy();
  expect(screen.getByText("It needs 2.5 GB, and 1.2 GB is free on this Mac.")).toBeTruthy();
  expect(short.download).not.toHaveBeenCalled();
  await user.click(button("Check again"));
  expect(short.reload).toHaveBeenCalled();
  expect(button("Set up later")).toBeTruthy();
  const enough = speech();
  update({ speech: enough });
  expect(enough.download).not.toHaveBeenCalled();
  expect(button("Download speech model · 2.5 GB").disabled).toBe(false);
});
it("shows the percent, and the time left only after five seconds of progress", () => {
  vi.useFakeTimers();
  step(2);
  const { update } = setup({ speech: speech({ busy: true, fraction: 0.1 }) });
  expect(screen.getByText("Downloading… 10%")).toBeTruthy();
  vi.advanceTimersByTime(4000);
  update({ speech: speech({ busy: true, fraction: 0.2 }) });
  expect(screen.getByText("Downloading… 20%")).toBeTruthy();
  vi.advanceTimersByTime(26000);
  update({ speech: speech({ busy: true, fraction: 0.3 }) });
  // 20 % in 30 seconds, so the remaining 70 % take 105 seconds.
  expect(screen.getByText("Downloading… 30% · about 2 min left")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("30");
  vi.advanceTimersByTime(30000);
  update({ speech: speech({ busy: true, fraction: 0.6 }) });
  // 50 % in 60 seconds, so the remaining 40 % take 48 seconds.
  expect(screen.getByText("Downloading… 60% · less than a minute left")).toBeTruthy();
});
it("never downloads speaker labels by itself", async () => {
  step(2);
  const busy = speech({ busy: true });
  const { user, update } = setup({ speech: busy });
  const done = speech({ ready: true });
  update({ speech: done });
  await user.click(button("Continue"));
  update({ speech: done, leaving: true });
  expect(busy.downloadSpeakers).not.toHaveBeenCalled();
  expect(done.downloadSpeakers).not.toHaveBeenCalled();
});
it("downloads speaker labels with their own button, and says how it goes", async () => {
  step(2);
  const off = speech();
  const { user, update } = setup({ speech: off });
  const row = () => screen.getByText("Speaker labels · 33 MB").closest("li")!;
  await user.click(button("Download speaker labels"));
  expect(off.downloadSpeakers).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(row());
  update({ speech: speech({ speakers: { status: "downloading" } }) });
  expect(row().textContent).toContain("Downloading…");
  expect(row().querySelector("button")).toBeNull();
  update({ speech: speech({ speakers: { status: "failed" } }) });
  expect(row().textContent).toContain("Couldn’t download. Press Download to try again.");
  expect(button("Download speaker labels")).toBeTruthy();
  update({ speech: speech({ speakers: { status: "ready" } }) });
  expect(row().textContent).toContain("Ready");
  expect(row().querySelector("button")).toBeNull();
});
it("says what each model is for", () => {
  step(2);
  setup({ speech: speech() });
  for (const text of ["I can’t work without my speech model. The other two are extras. Everything stays on your Mac.", "Speech model · 2.5 GB", "Needed. Without it I can’t write down meetings or type what you dictate.",
    "Optional, but recommended for better transcripts. Shows who said what in a meeting.", "Optional. Writes meeting summaries (briefs), polishes transcripts and cleans up dictation."]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  expect(screen.queryByRole("checkbox")).toBeNull();
});
it("starts Local AI only with its own button", async () => {
  step(2);
  const start = vi.fn(async () => {});
  const { user } = setup({ localAi: { ...localAi, start } });
  expect(start).not.toHaveBeenCalled();
  await user.click(button("Download Local AI model"));
  expect(start).toHaveBeenCalledOnce();
});

it("says which model it is and how it fits this Mac until there is a message", () => {
  step(2);
  const why = "Test, recommended for this Mac.";
  const { update } = setup({ localAi: { ...localAi, why } });
  expect(screen.getByText("Local AI model · 3.3 GB")).toBeTruthy();
  expect(screen.getByText(why)).toBeTruthy();
  update({ localAi: { ...localAi, why, status: "Not downloaded" } });
  expect(screen.getByText(why)).toBeTruthy();
  expect(screen.queryByText("Not downloaded")).toBeNull();
  update({ localAi: { ...localAi, why, installing: true, canPick: false, status: "Downloading… 37%" } });
  expect(screen.getByText(why)).toBeTruthy();
  expect(screen.getByText("Downloading… 37%")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download Local AI model" })).toBeNull();
  update({ localAi: { ...localAi, why, canPick: false, status: "Local AI is starting…" } });
  expect(screen.getByText("Local AI is starting…")).toBeTruthy();
  expect(screen.queryByText(why)).toBeNull();
  expect(screen.queryByRole("button", { name: "Download Local AI model" })).toBeNull();
});

it("lets macOS ask for the microphone first, and never by itself", async () => {
  step(3);
  const { props, user } = setup({ snapshot: snap({ microphone: "not_determined" }) });
  expect(props.onRequestMicrophone).not.toHaveBeenCalled();
  await user.click(button("Allow"));
  expect(props.onRequestMicrophone).toHaveBeenCalledOnce();
  // The user said no: the snapshot has not changed, and the button is back.
  expect(await screen.findByRole("button", { name: "Allow" })).toBeTruthy();
});
it("gives the button back after a minute without an answer", async () => {
  vi.useFakeTimers();
  step(3);
  const { props } = setup({ snapshot: snap({ accessibility: "denied" }) });
  await act(async () => { button("Open System Settings").click(); });
  expect(props.onOpenSystemSettings).toHaveBeenCalledWith("accessibility");
  expect(screen.queryByRole("button", { name: "Open System Settings" })).toBeNull();
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(button("Open System Settings")).toBeTruthy();
  expect(props.onRefreshSnapshot).toHaveBeenCalled();
});
it("keeps the Input Monitoring row with its tick once it is granted", () => {
  step(3);
  const off = snap({ input_monitoring: "denied" });
  const { update } = setup({ snapshot: { ...off, shortcuts: { ...off.shortcuts, running: false } } });
  const reason = () => document.getElementById(button("Continue").getAttribute("aria-describedby") ?? "")?.textContent;
  expect(reason()).toBe("Still needed: Input Monitoring.");
  update({ snapshot: snap() });
  expect(screen.getByText("Input Monitoring").closest("li")!.textContent).toContain("Allowed");
  expect(button("Continue").disabled).toBe(false);
  expect(reason()).toBeUndefined();
});
it("can go on without the Mac app's bridge", async () => {
  step(3);
  const { user } = setup({ snapshot: null, onRefreshSnapshot: vi.fn(async () => { throw new Error("no bridge"); }) });
  expect(button("Continue").disabled).toBe(true);
  await user.click(screen.getAllByRole("button", { name: "Check again" })[0]);
  await user.click(button("Skip dictation for now"));
  expect(heading("What should I call you?")).toBeTruthy();
});
it("shows why System Settings did not open", async () => {
  step(3);
  const { user } = setup({ snapshot: snap({ microphone: "denied" }), onOpenSystemSettings: vi.fn(async () => { throw new Error("Not possible."); }) });
  await user.click(button("Open System Settings"));
  expect((await screen.findByRole("alert")).textContent).toBe("Not possible.");
  expect(button("Open System Settings")).toBeTruthy();
});

async function emit(event: string, armId: string, detail = {}) {
  await act(async () => { window.dispatchEvent(new CustomEvent(`parello:practice-${event}`, { detail: { armId, ...detail } })); });
}
it("practices with the real shortcut and releases it on the way out", async () => {
  step(4);
  const { props, user } = setup();
  const field = screen.getByRole("textbox", { name: "Practice dictation" });
  await waitFor(() => expect(document.activeElement).toBe(field));
  const armId = vi.mocked(props.onArmPractice).mock.calls[0][0];
  expect(button("Sounds right").disabled).toBe(true);
  expect(document.getElementById(button("Sounds right").getAttribute("aria-describedby")!)!.textContent).toBe("Practice once first, or skip this.");
  await emit("ready", armId);
  expect(screen.getByText("Listening")).toBeTruthy();
  await emit("result", armId, { text: "Hello from my Mac." });
  expect(screen.getByText("Hello from my Mac.")).toBeTruthy();
  await user.click(button("Sounds right"));
  expect(heading("What should I call you?")).toBeTruthy();
  expect(props.onDisarmPractice).toHaveBeenCalledWith(armId);
  expect(props.onPracticeScope).toHaveBeenLastCalledWith(false);
});
it("releases the shortcut when the page goes away", async () => {
  step(4);
  const { props } = setup();
  await waitFor(() => expect(props.onArmPractice).toHaveBeenCalled());
  window.dispatchEvent(new Event("pagehide"));
  expect(props.onDisarmPractice).toHaveBeenCalledWith(vi.mocked(props.onArmPractice).mock.calls[0][0]);
  expect(props.onPracticeScope).toHaveBeenLastCalledWith(false);
});
it("offers practice again when it could not start, and when the window comes back", async () => {
  step(4);
  const arm = vi.fn(async (_id: string) => {});
  arm.mockRejectedValueOnce(new Error("Return to Parello and focus the practice field."));
  const { user } = setup({ onArmPractice: arm });
  expect((await screen.findByRole("alert")).textContent).toBe("Return to Parello and focus the practice field.");
  await user.click(button("Start practice"));
  expect(arm).toHaveBeenCalledTimes(2);
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(arm).toHaveBeenCalledTimes(3);
});
it.each([
  ["the microphone is off", { snapshot: snap({ microphone: "denied" }) }, /microphone/],
  ["the shortcut does not run", { snapshot: { ...snap(), shortcuts: { ...snap().shortcuts, running: false } } }, /shortcut/],
])("says why practice is off when %s, and can be skipped", async (_why, patch, text) => {
  step(4);
  const { props, user } = setup(patch);
  expect(screen.getByText(text, { selector: ".on-note" }).id).toBe(button("Sounds right").getAttribute("aria-describedby"));
  await user.click(button("Skip"));
  expect(heading("What should I call you?")).toBeTruthy();
  expect(props.onArmPractice).not.toHaveBeenCalled();
});
it.each([["downloads", speech({ busy: true })], ["is missing", speech()]])("skips practice while the speech model %s, also on the way back", async (_why, model) => {
  step(3);
  const { props, user, update } = setup({ speech: model });
  await user.click(button("Continue"));
  expect(heading("What should I call you?")).toBeTruthy();
  await user.click(button("‹ Back"));
  expect(heading("Let me hear you")).toBeTruthy();
  expect(props.onArmPractice).not.toHaveBeenCalled();
  update({ speech: speech({ ready: true }) });
  await user.click(button("Continue"));
  expect(heading("Now say something")).toBeTruthy();
});
it("starts practice after a reload as soon as the speech model has been looked up", async () => {
  step(4);
  const { props, update } = setup({ speech: speech({ option: undefined }) });
  expect(props.onArmPractice).not.toHaveBeenCalled();
  update({ speech: speech({ ready: true }) });
  expect(heading("Now say something")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "Practice dictation" })).toBeTruthy();
  expect(button("Sounds right")).toBeTruthy();
  await waitFor(() => expect(props.onArmPractice).toHaveBeenCalled());
});

it("goes on without a name, and without saving one", async () => {
  step(5);
  const { props, user } = setup();
  await user.click(button("Skip"));
  expect(heading("You’re all set!")).toBeTruthy();
  expect(props.onSaveName).not.toHaveBeenCalled();
});
it("shows a name that could not be saved and lets the user go on", async () => {
  step(5);
  const { user } = setup({ onSaveName: vi.fn(async () => { throw new Error("Disk is read-only."); }) });
  await user.type(screen.getByRole("textbox", { name: "Your first name" }), "Ada{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Disk is read-only.");
  await user.click(button("Continue without a name"));
  expect(heading("You’re all set!")).toBeTruthy();
});

it("lists only what is really on", () => {
  step(6);
  const { update } = setup({ speech: speech({ ready: true, speakers: { status: "ready" } }) });
  for (const on of ["Speech model ready", "Speaker labels on", "Dictation ready"]) expect(screen.getByText(on)).toBeTruthy();
  update({ speech: speech({ busy: true }), snapshot: snap({ microphone: "denied" }) });
  for (const off of ["Speech model ready", "Speaker labels on", "Dictation ready", "Local AI ready"]) expect(screen.queryByText(off)).toBeNull();
});
it("stays on the last step when setup cannot be saved, and tries again", async () => {
  step(6);
  const { props, user, update } = setup();
  expect(screen.queryByRole("button", { name: "Start the tour again" })).toBeNull();
  await user.click(button("Open Parello"));
  update({ actionError: "Setup could not be saved." });
  expect(screen.getByRole("alert").textContent).toBe("Setup could not be saved.");
  await user.click(button("Open Parello"));
  expect(props.onFinish).toHaveBeenCalledTimes(2);
});
it("offers a way into the app when setup cannot be saved", async () => {
  step(6);
  const onOpenAnyway = vi.fn();
  const { props, user, update } = setup({ onOpenAnyway });
  expect(screen.queryByRole("button", { name: "Open Parello anyway" })).toBeNull();
  update({ actionError: "Setup could not be saved." });
  expect(screen.queryByRole("button", { name: "Open Parello" })).toBeNull();
  await user.click(button("Open Parello anyway"));
  expect(onOpenAnyway).toHaveBeenCalledOnce();
  expect(props.onFinish).not.toHaveBeenCalled();
});
it("flies to the logo, then hands over and forgets the step", () => {
  vi.useFakeTimers();
  step(6);
  const onLeft = vi.fn();
  const { update } = setup({ onLeft });
  update({ onLeft, leaving: true });
  expect(document.querySelector(".on-travel")).toBeTruthy();
  expect(sessionStorage.getItem("parello.onboarding")).toBeNull();
  expect(onLeft).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1250); });
  expect(onLeft).toHaveBeenCalledOnce();
});
it("does not fly with reduced motion", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  step(6);
  const onLeft = vi.fn();
  const { update } = setup({ onLeft });
  update({ onLeft, leaving: true });
  expect(onLeft).toHaveBeenCalledOnce();
  expect(document.querySelector(".on-travel")).toBeNull();
});

it("says in plain words when speech recognition cannot run here", async () => {
  step(2);
  setup({ speech: speech({ option: { size_label: "2.5 GB", runtime_available: false } }) });
  expect(screen.getByRole("alert").textContent).toContain("Speech recognition isn’t available");
  expect(screen.getByRole("alert").textContent).toContain("Quit Parello and open it again. If that doesn’t help, reinstall Parello.");
  cleanup();
  step(1);
  setup();
  expect(screen.getByText("Setup takes a few minutes.")).toBeTruthy();
});

it("says Almost ready until the speech model is there", () => {
  step(6);
  const { update } = setup({ speech: speech(), name: "Mia" });
  expect(heading("Almost ready, Mia!")).toBeTruthy();
  update({ speech: speech(), name: "" });
  expect(heading("Almost ready!")).toBeTruthy();
});
