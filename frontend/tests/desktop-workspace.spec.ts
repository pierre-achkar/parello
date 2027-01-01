import { expect, test, type Page } from "@playwright/test";

const settings = {
  mode: "transcribe",
  language: "auto",
  num_speakers: null,
  min_speakers: null,
  max_speakers: null,
  speaker_names: "",
  initial_prompt: "",
  timestamps: true,
  llm_local_model: "qwen3.5:4b",
};

const preferences = {
  version: 1,
  setup_version: 1,
  setup_skipped: false,
  history_enabled: true,
  audio_retention: "never",
  language: "auto",
  stt_profile: "fast",
  cleanup_enabled: true,
  local_model: "qwen3.5:4b",
};

const capabilities = {
  version: "fixture",
  asr_backend: "parakeet",
  asr_error: null,
  asr_model: "parakeet-local",
  asr_cached: true,
  diarization_available: false,
  diarization_error: null,
  diarization_model: "",
  diarization_cached: false,
  languages: [{ code: "auto", label: "Detect automatically" }, { code: "en", label: "English" }, { code: "de", label: "German" }],
  audio_extensions: [".wav"],
  live: { available: false, error: null, backend: null, model: "", cached: false },
  dictation_stt: { profiles: [] },
  llm: {
    local: { available: false, model: "qwen3.5:4b", context_length: null, error: "Ollama is unavailable." },
  },
};

const dictationCapabilities = {
  stt: {
    status: "ready",
    backend: "parakeet",
    model: "parakeet-local",
    cached: true,
    profile: "fast",
    language: "auto",
    language_compatible: true,
    partials: false,
    error: null,
  },
  cleanup: {
    status: "unavailable",
    model: "qwen3.5:4b",
    size_bytes: null,
    context_length: null,
    error: "Ollama is unavailable.",
    latency_profile: null,
    memory_profile: null,
  },
};

const transforms = {
  transforms: [
    { id: "minimal-cleanup", name: "Minimal cleanup", prompt: "Preserve the speaker's words.", is_builtin: true },
    { id: "concise-rewrite", name: "Concise rewrite", prompt: "Make it concise.", is_builtin: true },
  ],
  selected_transform_id: "minimal-cleanup",
};

async function installFixtures(page: Page, setupVersion = 1, options: {
  liveAvailable?: boolean;
  liveCached?: boolean;
  asrCached?: boolean;
  mode?: string;
  diarizationAvailable?: boolean;
  jobs?: { jobs: unknown[] };
  dictations?: { items: unknown[]; next_cursor: string | null };
  jobsError?: string;
  speechReady?: () => boolean;
  speakerPackMissing?: boolean;
  beforeSpeechDownload?: () => Promise<void>;
  localAi?: boolean;
} = {}) {
  // The app only runs inside the Mac app's web view, which always provides this bridge.
  // Tests that script native calls add their own over it.
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
      shortcuts: { key: "fn", label: "fn", running: true, error: null },
      audio_devices: [],
      selected_audio_device_id: null,
    };
    // The tour asks for the Flow Bar. A test sets `flowBarBox` to say where it is, and reads the calls.
    const flowBarCalls: boolean[] = [];
    Object.defineProperty(window, "flowBarCalls", { value: flowBarCalls });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { parello: { postMessage: async ({ type, active }: { type: string; active?: boolean }) => {
        if (type === "flowbar.show") {
          flowBarCalls.push(active!);
          return { ok: true, value: (active && Reflect.get(window, "flowBarBox")) || null };
        }
        return { ok: true, value: type.startsWith("meeting.capture.") ? { started: true, stopped: true, cancelled: true } : snapshot };
      } } } },
    });
  });
  let dictationPreferences = { ...preferences, setup_version: setupVersion };
  const parakeet = {
    id: "mlx-community/parakeet-tdt-0.6b-v3", family: "parakeet", label: "Parakeet TDT v3",
    languages: "25 European languages", size_bytes: 2_500_000_000, size_label: "2.5 GB", custom: false,
    runtime_available: true, ready: false, disk_warning: null,
  };
  const modelRow = (role: string, title: string) => ({
    role, title, recommended: { model: parakeet.id, reason: "Recommended: fastest and keeps English and German when you switch." },
    selected: null, effective: { model: parakeet.id, family: "parakeet" }, ready: false,
    options: [parakeet],
  });
  const modelsOverview: Record<string, any> = {
    machine: { chip: "Apple M4 Pro", memory_gb: 24, free_disk_gb: 312 },
    roles: [
      modelRow("dictation", "Dictation speech"),
      {
        ...modelRow("meeting", "Meeting transcription"),
        live_info: { model: parakeet.id, label: parakeet.label, size_label: "2.5 GB", size_bytes: 2_500_000_000,
          runtime_available: true, ready: false, disk_warning: null },
      },
    ],
    operation: { status: "idle", backend: null, model: null, error: null, phase: "idle", request_id: null },
    ...(options.speakerPackMissing && { speaker_pack: { status: "missing" } }),
  };
  if (options.localAi) {
    modelsOverview.roles.push({
      role: "local_ai", title: "Local AI", recommended: { model: "gemma4:e4b", reason: "Recommended for this Mac’s 24 GB of memory: the best cleanup and briefs in our tests." },
      selected: null, effective: { model: "gemma4:e4b", family: "gemma" }, ready: false, model_status: "missing",
      options: [{ id: "gemma4:e4b", family: "gemma", label: "Gemma 4 E4B (Ollama)", ready: false, fit: "fits" }],
    });
  }
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const speechReady = options.speechReady?.();
    if (path === "/api/dictation-preferences" && route.request().method() === "POST") {
      dictationPreferences = { ...dictationPreferences, ...route.request().postDataJSON() };
    }
    if (speechReady) {
      for (const row of modelsOverview.roles) if (row.role !== "local_ai") row.ready = true;   // speech says nothing about Local AI
      parakeet.ready = true;
      modelsOverview.roles[1].live_info.ready = true;
      modelsOverview.operation = { ...modelsOverview.operation, status: "ready", phase: "ready" };
    } else if (speechReady === false && modelsOverview.operation.status === "ready") {
      for (const row of modelsOverview.roles) row.ready = false;   // a model that was taken away again
      parakeet.ready = false;
      modelsOverview.operation = { ...modelsOverview.operation, status: "idle", phase: "idle" };
    }
    const values: Record<string, unknown> = {
      "/api/capabilities": {
        ...capabilities,
        asr_cached: speechReady ?? options.asrCached ?? capabilities.asr_cached,
        diarization_available: options.diarizationAvailable ?? capabilities.diarization_available,
        live: {
          ...capabilities.live,
          available: options.liveAvailable ?? capabilities.live.available,
          cached: speechReady ?? options.liveCached ?? capabilities.live.cached,
        },
      },
      "/api/settings": { ...settings, mode: options.mode ?? settings.mode },
      "/api/jobs": options.jobs ?? { jobs: [] },
      "/api/live/recoveries": { sessions: [] },
      "/api/dictionary": { entries: [] },
      "/api/snippets": { snippets: [] },
      "/api/dictation-history": options.dictations ?? { items: [], next_cursor: null },
      "/api/dictation-preferences": dictationPreferences,
      "/api/dictation-capabilities": speechReady === false
        ? { ...dictationCapabilities, stt: { ...dictationCapabilities.stt, status: "unavailable", cached: false } }
        : dictationCapabilities,
      "/api/dictation-models/download": options.speechReady
        ? modelsOverview.operation
        : { status: "ready", backend: "parakeet", model: "parakeet-local", error: null },
      "/api/meeting-models": {
        roles: [
          { role: "live", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3", cached: false, preparation: null },
          { role: "final", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3", cached: false, preparation: null },
        ],
      },
      "/api/models": modelsOverview,
      "/api/transforms": transforms,
      "/api/insights": {
        total_hours: 0,
        jobs_done: 0,
        jobs_transcript_only: 0,
        jobs_with_speakers: 0,
        avg_speed: null,
        origin: { live: 0, upload: 0 },
        daily: [],
        streak: { current: 0, longest: 0 },
        week: { dictation_words: 0, dictation_seconds: 0, wpm: null, transcribed_hours: 0, meetings: 0, imports: 0 },
        daily14: [],
      },
    };
    if (path === "/api/models/dictation/download" && route.request().method() === "POST") {
      await options.beforeSpeechDownload?.();
      modelsOverview.operation = {
        status: "downloading", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3",
        error: null, request_id: "preparation-1", role: "final", revision: null,
        phase: "downloading", downloaded_bytes: 500, total_bytes: 1000, bytes_per_sec: 10,
      };
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(modelsOverview.operation) });
      return;
    }
    if (path === "/api/meeting-models/download" && route.request().method() === "POST") {
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          status: "downloading", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3",
          error: null, request_id: "preparation-1", role: "live", revision: null,
          phase: "downloading", downloaded_bytes: null, total_bytes: null, bytes_per_sec: null,
        }),
      });
      return;
    }
    if (path === "/api/model-preparation/cancel" && route.request().method() === "POST") {
      modelsOverview.operation = { ...modelsOverview.operation, status: "idle", phase: "cancelled" };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "idle", backend: "parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3",
          error: null, request_id: "preparation-1", role: "live", revision: null,
          phase: "cancelled", downloaded_bytes: null, total_bytes: null, bytes_per_sec: null,
        }),
      });
      return;
    }
    const body = path === "/api/jobs" && options.jobsError
      ? { detail: options.jobsError }
      : values[path] ?? {};
    await route.fulfill({
      status: path === "/api/jobs" && options.jobsError ? 503 : 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

/** From the welcome step to Home, without dictation. */
async function leaveOnboarding(page: Page) {
  await page.getByRole("button", { name: "Skip dictation for now" }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Open Parello" }).click();
}

test("Home is the workspace start while navigation, legacy routes, and browser history keep working", async ({ page }, testInfo) => {
  await installFixtures(page);

  await page.setViewportSize({ width: 1350, height: 850 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("home-1350x850.png"), fullPage: true });

  const sidebar = page.locator(".sidebar");
  await page.keyboard.press("Tab");
  await expect(sidebar.locator(".brand")).toBeFocused();

  const dictation = sidebar.getByRole("button", { name: "Dictation", exact: true });
  const home = sidebar.getByRole("button", { name: "Home", exact: true });
  const meetings = sidebar.getByRole("button", { name: "Transcribe", exact: true });
  await expect(home).toHaveAttribute("aria-current", "page");
  await expect(dictation).not.toHaveAttribute("aria-current", "page");

  const dictationPaths = await dictation.locator("svg path").evaluateAll((paths) => paths.map((path) => path.getAttribute("d")));
  const homePaths = await home.locator("svg path").evaluateAll((paths) => paths.map((path) => path.getAttribute("d")));
  expect(homePaths).not.toEqual(dictationPaths);

  await meetings.click();
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
  await expect(meetings).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\?view=meetings$/);

  await dictation.click();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\?view=dictation$/);

  await sidebar.getByRole("button", { name: "Parello", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect(page).toHaveURL(/\?view=home$/);

  await page.goBack();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();

  await page.goto("/?view=settings");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect(page).toHaveURL(/\?view=home$/);

  await page.goto("/?view=transcribe");
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
  await expect(meetings).toHaveAttribute("aria-current", "page");
  await page.goto("/?view=history");
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("home-1000x700.png"), fullPage: true });
});

test("permission denial keeps navigation and file transcription available", async ({ page }, testInfo) => {
  await installFixtures(page, 0, { speechReady: () => true, speakerPackMissing: true });
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "denied", accessibility: "denied", input_monitoring: "denied" },
      shortcuts: { key: "fn", label: "fn", running: false, error: null },
      audio_devices: [],
      selected_audio_device_id: null,
    };
    const actions: string[] = [];
    Object.defineProperty(window, "parelloPermissionTestActions", { value: actions });
    Object.defineProperty(window, "parelloPermissionTestSnapshot", { value: snapshot });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { parello: { postMessage: async ({ type }: { type: string }) => {
        actions.push(type);
        return { ok: true, value: snapshot };
      } } } },
    });
  });

  await page.setViewportSize({ width: 720, height: 540 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Hi, I’m Parello." })).toBeFocused();
  await expect(page.getByRole("button", { name: "Let’s get started" })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("setup-narrow-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light");
  await page.screenshot({ path: testInfo.outputPath("setup-narrow-light.png") });
  // The onboarding works by keyboard alone, and speaker labels are only downloaded when their button is pressed.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Teach me to listen" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Download speaker labels" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Let me hear you" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await leaveOnboarding(page);
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect(page.locator(".home-setup")).toHaveCount(1);
  await expect(page.getByText("Speaker labels show who said what in a meeting. Optional, 33 MB.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download speaker labels" })).toBeVisible();
  await expect(page.getByText(/in any app to dictate/)).toHaveCount(0);

  const sidebar = page.locator(".sidebar");
  await sidebar.getByRole("button", { name: "Transcribe", exact: true }).click();
  await expect(page.getByRole("button", { name: "Choose a file or drop it here" })).toBeEnabled();
  await expect(page.getByRole("textbox", { name: "Practice dictation" })).toHaveCount(0);
  const upload = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/jobs"));
  await page.locator('input[type="file"]').setInputFiles({ name: "sample.wav", mimeType: "audio/wav", buffer: Buffer.from("fixture audio") });
  expect((await upload).postData()).toContain("sample.wav");
  const beforeDictation = await page.evaluate(() => Reflect.get(window, "parelloPermissionTestActions"));
  expect(beforeDictation).not.toContain("permissions.request");
  expect(beforeDictation).not.toContain("settings.open");
  expect(beforeDictation).not.toContain("practice.scope");
  await page.evaluate(() => {
    const snapshot = Reflect.get(window, "parelloPermissionTestSnapshot");
    snapshot.permissions.microphone = "granted";
    snapshot.shortcuts.running = true;
    window.dispatchEvent(new Event("focus"));
  });
  await sidebar.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await expect(page.getByText("Allow Accessibility so Parello can type into the app you’re using.")).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "parelloPermissionTestActions"))).not.toContain("settings.open");
  await page.getByRole("button", { name: "Set up dictation" }).click();
  const accessibility = page.getByRole("button", { name: "Open System Settings for Accessibility" });
  await expect(accessibility).toBeVisible();
  await accessibility.click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "parelloPermissionTestActions"))).toContain("settings.open");
  await expect(page.getByRole("heading", { name: "Set up dictation" })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await sidebar.getByRole("button", { name: "Parello", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "parelloPermissionTestActions"))).not.toContain("permissions.request");
});

test("Home shows the latest transcript and recent dictations to pick up", async ({ page }, testInfo) => {
  const meeting = {
    id: "synthetic-home-meeting", filename: "planning.wav", title: "Quarterly planning",
    mode: "both", language: "en", detected_language: "English", num_speakers: 2,
    status: "done", stage: "done", stage_label: "Finished", indeterminate: false,
    error: null, duration: 1200, speakers: ["Speaker 1"], created_at: Date.now() / 1000,
    elapsed: 4, eta: null, progress: 1, outputs: [], cancellable: false, retryable: false,
    retry_of: null, brief_generating: false, origin: "upload", asr_backend: "parakeet",
    asr_model: "fixture", diarization_model: "fixture", live_backend: null, live_model: null,
  };
  const dictation = {
    id: "synthetic-home-dictation", session_id: "fixture-session", created_at: new Date().toISOString(),
    raw_text: "Review the budget", final_text: "Review the travel budget before Friday.",
    language: "en", backend: "parakeet", model_id: "fixture", duration_s: 8,
    timing_ms: {}, cleanup_status: "completed", cleanup_model: null, cleanup_warning: null,
    paste_status: "verified", paste_reason: null, paste_at: null,
  };
  await installFixtures(page, 1, {
    jobs: { jobs: [meeting] },
    dictations: { items: [dictation], next_cursor: null },
  });

  await page.setViewportSize({ width: 720, height: 540 });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Quarterly planning/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Review the travel budget before Friday/ })).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", colorScheme);
    await expect(page.getByRole("heading", { name: "This week" })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`home-narrow-${colorScheme}.png`) });
  }
});

test("dark recovery links use the approved high-contrast accent", async ({ page }) => {
  await installFixtures(page, 1, { jobsError: "The meeting list is unavailable." });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");

  await expect(page.getByRole("alert")).toContainText("The meeting list is unavailable.");
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  expect(await retry.evaluate((button) => getComputedStyle(button).color)).toBe("rgb(95, 220, 210)");
});

test("Settings drops the folder and Accessibility errors once they are fixed elsewhere", async ({ page }) => {
  await installFixtures(page);
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "granted", accessibility: "denied", input_monitoring: "not_required" },
      shortcuts: { key: "fn", label: "fn", running: true, error: null }, audio_devices: [], selected_audio_device_id: null,
    };
    Object.defineProperty(window, "testSnapshot", { value: snapshot });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { parello: {
      postMessage: async () => ({ ok: true, value: structuredClone(snapshot) }),
    } } } });
  });
  let missing = true;
  await page.route("**/api/settings", (route) => route.fulfill({
    json: { ...settings, output_folder: "/Volumes/Work/Notes", output_folder_missing: missing } }));
  await page.goto("/?view=settings");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("/Volumes/Work/Notes can’t be found. Its drive may not be connected.");
  missing = false;
  await expect(dialog.getByRole("alert")).toHaveCount(0, { timeout: 8000 });
  await expect(dialog.getByText("/Volumes/Work/Notes")).toBeVisible();

  await dialog.getByRole("button", { name: "Permissions", exact: true }).click();
  await expect(dialog.getByText("Not allowed")).toBeVisible();
  await page.evaluate(() => { Reflect.get(window, "testSnapshot").permissions.accessibility = "granted"; });
  await expect(dialog.getByText("Not allowed")).toHaveCount(0, { timeout: 8000 });
  await expect(dialog.getByText("Allowed · Parello can type into other apps")).toBeVisible();
});

test("Rewrites opens Settings on Models, and the sidebar still opens General", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/?view=transforms");
  await page.getByRole("button", { name: "Open Models", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Models", exact: true })).toHaveAttribute("aria-current", "page");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
});

test("synthetic workspace views are usable at desktop and compact sizes without external requests", async ({ page }, testInfo) => {
  const blockedExternalRequests: string[] = [];
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (new URL(url).origin !== "http://127.0.0.1:5174") {
      blockedExternalRequests.push(url);
      await route.abort("blockedbyclient");
    } else {
      await route.continue();
    }
  });
  await installFixtures(page);
  await page.emulateMedia({ reducedMotion: "reduce" });

  for (const viewport of [{ width: 1350, height: 850 }, { width: 1000, height: 700 }]) {
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`home-${viewport.width}x${viewport.height}.png`), fullPage: true });
    await page.locator(".sidebar").getByRole("button", { name: "Transcribe", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`meetings-${viewport.width}x${viewport.height}.png`), fullPage: true });

    await page.goto("/?view=dictation");
    await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`dictation-${viewport.width}x${viewport.height}.png`), fullPage: true });

    for (const view of ["Vocabulary", "Inserts", "Rewrites"] as const) {
      await page.locator(".sidebar").getByRole("button", { name: view, exact: true }).click();
      await expect(page.getByRole("heading", { name: view, exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`${view.toLowerCase()}-${viewport.width}x${viewport.height}.png`), fullPage: true });
    }

    await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`settings-${viewport.width}x${viewport.height}.png`), fullPage: true });
    await page.getByRole("button", { name: "Permissions", exact: true }).click();
    await expect(page.getByText("Status comes directly from macOS.")).toBeVisible();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
  }

  expect(blockedExternalRequests).toEqual([]);

  const outboundProbeWasBlocked = await page.evaluate(async () => {
    try {
      await fetch("https://flow-network-guard.invalid/probe", { mode: "no-cors" });
      return false;
    } catch {
      return true;
    }
  });
  expect(outboundProbeWasBlocked).toBe(true);
  expect(blockedExternalRequests).toEqual(["https://flow-network-guard.invalid/probe"]);
});

test("first-run speech download stays visible through setup and finishes on Home", async ({ page }) => {
  let ready = false;
  let downloads = 0;
  await installFixtures(page, 0, { speechReady: () => ready });
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/models/dictation/download")) downloads++;
  });
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
      shortcuts: { key: "fn", label: "fn", running: true, error: null },
      audio_devices: [],
      selected_audio_device_id: null,
    };
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { parello: { postMessage: async ({ type, active }: { type: string; active?: boolean }) => {
        if (type === "dictation.available") Object.assign(window, { dictationAvailable: active });
        if (type !== "snapshot" && type !== "practice.scope") throw new Error(`Unexpected native action: ${type}`);
        return { ok: true, value: snapshot };
      } } } },
    });
  });

  await page.goto("/?view=dictation");
  await expect(page).toHaveTitle("Parello");
  await expect(page.getByRole("heading", { name: "Hi, I’m Parello." })).toBeVisible();
  expect(downloads).toBe(0);
  await page.getByRole("button", { name: "Let’s get started" }).click();
  // Nothing downloads until the user asks for it.
  const download = page.getByRole("button", { name: "Download speech model · 2.5 GB" });
  await expect(download).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up later" })).toBeVisible();
  expect(downloads).toBe(0);
  await download.click();
  await expect(page.getByText("Downloading… 50%")).toBeVisible();
  expect(downloads).toBe(1);
  await page.reload();
  await expect(page.getByText("Downloading… 50%")).toBeVisible();
  await page.getByRole("button", { name: "Continue in the background" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  // Nothing to practice with yet: straight to the name, and the last step names the shortcut.
  await expect(page.getByRole("heading", { name: "What should I call you?" })).toBeVisible();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page.getByText(/still downloading. After that, fn is your dictation shortcut/)).toBeVisible();
  await page.getByRole("button", { name: "Open Parello" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page).toHaveURL(/\?view=home$/);
  await expect(page.getByRole("button", { name: "View download" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Speech model download" })).toHaveAttribute("value", "0.5");
  await expect(page.locator(".home-setup")).toHaveCount(1);
  // The other pages wait for it too, without a warning.
  for (const name of ["Transcribe", "Dictation"]) {
    await page.locator(".sidebar").getByRole("button", { name, exact: true }).click();
    await expect(page.locator(".alert--busy")).toContainText("Downloading the speech model… 50%");
    await expect(page.locator(".alert--warn")).toHaveCount(0);
  }
  await page.locator(".sidebar").getByRole("button", { name: "Home", exact: true }).click();
  const dictationAvailable = () => page.evaluate(() => Reflect.get(window, "dictationAvailable"));
  expect(await dictationAvailable()).toBe(false);
  const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/capabilities"));
  ready = true;
  expect((await (await refreshed).json()).asr_cached).toBe(true);
  await expect(page.locator(".home-setup")).toHaveCount(0);
  await expect.poll(dictationAvailable).toBe(true);
  expect(downloads).toBe(1);
});

test("a model download started in Settings shows in the sidebar on every page", async ({ page }) => {
  await installFixtures(page, 1, { localAi: true, speechReady: () => true });
  let started = false;
  const downloading = { state: "downloading", model: "gemma4:e4b", completed: 50, total: 100, message: "" };
  await page.route("**/api/models/local_ai/**", async (route) => {
    const request = route.request();
    if (request.url().endsWith("/check")) {
      return route.fulfill({ json: { model: "gemma4:e4b", installed: false, size_bytes: 9_500_000_000, ollama: "running", can_download: true, message: "" } });
    }
    if (request.method() === "POST") started = true;
    if (request.method() === "DELETE") started = false;
    return route.fulfill({ json: started ? downloading : { state: "idle", model: null, completed: 0, total: 0, message: "" } });
  });

  await page.goto("/");
  const sidebar = page.locator(".sidebar");
  await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Models", exact: true }).click();
  await expect(dialog.getByText("Recommended for this Mac’s 24 GB of memory: the best cleanup and briefs in our tests.")).toBeVisible();
  await dialog.getByRole("button", { name: "Download", exact: true }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(sidebar.getByText("Downloading Local AI…")).toBeVisible();
  await expect(sidebar.getByText("50% · Don’t quit Parello")).toBeVisible();
  await sidebar.getByRole("button", { name: "Vocabulary", exact: true }).click();
  await expect(sidebar.getByText("Downloading Local AI…")).toBeVisible();
  await sidebar.getByRole("button", { name: "Parello", exact: true }).click();
  await expect(page.getByText("Downloading Local AI… 50%")).toBeVisible();
  await expect(page.getByRole("button", { name: "View download" })).toBeVisible();
  await sidebar.getByRole("button", { name: /Downloading Local AI/ }).click();
  await dialog.getByRole("button", { name: "Cancel download" }).click();
  await expect(sidebar.getByText("Downloading Local AI…")).toHaveCount(0);
  await expect(page.getByText("Downloading Local AI… 50%")).toHaveCount(0);
});

test("first-run setup downloads an extra model only with its own button", async ({ page }) => {
  let speechDone = false;
  await installFixtures(page, 0, { speechReady: () => speechDone, localAi: true, speakerPackMissing: true });
  let speakerDownloads = 0;
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/models/speakers/download")) speakerDownloads++; });
  const installs: unknown[] = [];
  let started = false;
  const state = (pct: number) => ({ state: "downloading", model: "gemma4:e4b", completed: pct, total: 100, message: "" });
  await page.route("**/api/models/local_ai/**", async (route) => {
    const request = route.request();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.url().endsWith("/check")) {
      return json({ model: "gemma4:e4b", installed: false, size_bytes: 9_500_000_000, need_gb: 12.4, memory_gb: 24,
        free_disk_gb: 100, fit: "fits", disk: "ok", ollama: "running", can_download: true, message: "" });
    }
    if (request.method() === "POST") {
      installs.push(request.postDataJSON());
      started = true;
      return json(state(50), 202);
    }
    return json(started ? state(50) : { state: "idle", model: null, completed: 0, total: 0, message: "" });
  });

  await page.goto("/?view=dictation");
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await page.getByRole("button", { name: "Download speech model · 2.5 GB" }).click();
  await expect(page.getByRole("button", { name: "Download speaker labels" })).toBeVisible();
  const download = page.getByRole("button", { name: "Download Local AI model" });
  await expect(download).toBeVisible();
  expect(installs).toEqual([]);
  await download.click();
  const row = page.getByRole("listitem").filter({ hasText: "Local AI model · 9.5 GB" });
  await expect(row.getByText("Downloading… 50%")).toBeVisible();
  await expect(download).toHaveCount(0);
  speechDone = true;
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Open Parello" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.getByText("Downloading Local AI… 50%")).toBeVisible();
  expect(installs).toEqual([{ model: "gemma4:e4b" }]);
  expect(speakerDownloads).toBe(0);
});

test("only people who never finished setup see the onboarding, and it flies into Home", async ({ browser }) => {
  for (const setupVersion of [0, 1]) {
    const context = await browser.newContext({ reducedMotion: "no-preference" });
    const page = await context.newPage();
    await installFixtures(page, setupVersion, { speechReady: () => true });
    // An unfinished step must not bring the onboarding back for somebody who has finished setup.
    await page.addInitScript(() => sessionStorage.setItem("parello.onboarding", "6"));
    await page.goto("/");
    if (setupVersion === 0) {
      let saves = 0;
      page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/dictation-preferences")) saves++; });
      await page.getByRole("button", { name: "Open Parello" }).click();
      await expect(page.locator(".on-travel")).toBeVisible();
      await expect(page.locator(".on-home")).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(saves).toBe(1);
    }
    await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
    await expect(page.locator(".on, .on-home, .on-travel")).toHaveCount(0);
    await context.close();
  }
});

// Step 2 as tall as the Mac app shows it: with the speaker labels row, and the sentence under the Local AI row that its check brings.
async function openTallSecondStep(page: Page, speechReady: boolean) {
  await installFixtures(page, 0, { speechReady: () => speechReady, localAi: true, speakerPackMissing: true });
  await page.route("**/api/models/local_ai/**", (route) => route.fulfill({ json: route.request().url().endsWith("/check")
    ? { model: "gemma4:e4b", installed: false, size_bytes: 9_500_000_000, ollama: "running", can_download: true, message: "" }
    : { state: "idle", model: null, completed: 0, total: 0, message: "" } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await expect(page.getByRole("heading", { name: "Teach me to listen" })).toBeFocused();
  await expect(page.getByText("Gemma 4 E4B, recommended for this Mac.")).toBeVisible();
}

test("the onboarding's main button stays in view when a step is taller than the window", async ({ page }) => {
  await openTallSecondStep(page, true);
  const button = page.getByRole("button", { name: "Continue", exact: true });
  const body = page.locator(".on-body");
  // 960 × 900 fits the step. The Mac window opens at 960 × 640, and the notice at its top leaves the page 592 high.
  // In the smallest window the page is 760 × 440.
  for (const viewport of [{ width: 960, height: 900 }, { width: 960, height: 592 }, { width: 760, height: 440 }]) {
    await page.setViewportSize(viewport);
    await body.evaluate((el) => el.scrollTo(0, 0));
    await expect(button, `at ${viewport.width} × ${viewport.height}`).toBeInViewport({ ratio: 1 });
    // Nothing is lost behind the button: at the end of the scroll it sits 28 px under the step's last box, as it always did.
    await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    const tip = (await page.locator(".on-tip").boundingBox())!;
    expect((await button.boundingBox())!.y - (tip.y + tip.height)).toBeCloseTo(28, 0);
  }
});

test("while the speech model downloads, the onboarding keeps its button, its link and the line about not quitting in view", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 592 });
  await openTallSecondStep(page, false);
  const download = page.getByRole("button", { name: "Download speech model · 2.5 GB" });
  await expect(download).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Set up later" })).toBeInViewport({ ratio: 1 });
  await download.click();
  await expect(page.getByRole("button", { name: "Downloading…" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Continue in the background" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("Don’t quit Parello until the download finishes. Closing the window is fine.")).toBeInViewport({ ratio: 1 });
});

test("an error in the onboarding is not covered by the actions that stay in view", async ({ page }) => {
  await installFixtures(page, 0, { speechReady: () => true });
  await page.route("**/api/settings**", (route) => route.request().method() === "GET"
    ? route.fallback() : route.fulfill({ status: 500, json: { detail: "The disk is full." } }));
  await page.setViewportSize({ width: 760, height: 440 });   // the page in the smallest window
  await page.goto("/");
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("textbox", { name: "Your first name" }).fill("Ada");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const error = page.getByRole("alert");
  await expect(error).toHaveText("The disk is full.");
  // Visible means: the point in its middle belongs to it, nothing lies over it.
  expect(await error.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return el === top || el.contains(top);
  })).toBe(true);
});

test("an onboarding step that is only a little taller than the window loses nothing behind its actions", async ({ page }) => {
  await installFixtures(page, 0, { speechReady: () => true });
  await page.setViewportSize({ width: 960, height: 592 });   // the page in the window a new installation opens with
  await page.goto("/");
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Now say something" })).toBeVisible();
  // The step is taller than the window here; otherwise this test proves nothing.
  expect(await page.locator(".on-body").evaluate((body) => body.scrollHeight - body.clientHeight)).toBeGreaterThan(0);
  const link = page.getByRole("button", { name: "Open Keyboard" });
  await expect(link).toBeInViewport({ ratio: 1 });
  // Nothing of the link is behind the actions.
  const actions = (await page.locator(".on-actions").boundingBox())!;
  const box = (await link.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(actions.y);
  await expect(page.getByRole("button", { name: "Skip", exact: true })).toBeInViewport({ ratio: 1 });
});

test("setup that cannot be saved does not lock the user out", async ({ page }) => {
  let ready = true;
  await installFixtures(page, 0, { speechReady: () => ready, speakerPackMissing: true });
  await page.route("**/api/dictation-preferences", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { detail: "Dictation preferences were saved by a newer Parello version." } }) : route.fallback());
  await page.goto("/");
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Open Parello" }).click();
  await expect(page.getByRole("alert")).toHaveText("Dictation preferences were saved by a newer Parello version.");
  // Home offers the later setup screen only while the speech model is missing.
  ready = false;
  await page.getByRole("button", { name: "Open Parello anyway" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.locator(".on, .on-home")).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("parello.onboarding"))).toBeNull();
  // The later setup screen saves the same file, so it must let the user out too.
  await page.locator(".sidebar").getByRole("button", { name: "Dictation", exact: true }).click();
  await page.locator(".sidebar").getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "Finish speech setup" }).click();
  await page.getByRole("button", { name: "Set up later" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.getByText("Dictation preferences were saved by a newer Parello version.")).toBeVisible();
  await page.locator(".sidebar").getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(page.locator(".on")).toHaveCount(0);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Hi, I’m Parello." })).toBeVisible();
});

test("the onboarding never replaces an app that is already in use", async ({ page }) => {
  await installFixtures(page, 0, { speechReady: () => true });
  let fail = true;
  await page.route("**/api/dictation-preferences", (route) => fail ? route.fulfill({ status: 503, json: { detail: "Not ready." } }) : route.fallback());
  const failed = page.waitForResponse((response) => response.url().endsWith("/api/dictation-preferences") && response.status() === 503);
  await page.goto("/");
  await failed;
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  fail = false;
  const loaded = page.waitForResponse((response) => response.url().endsWith("/api/dictation-preferences") && response.ok());
  await page.locator(".sidebar").getByRole("button", { name: "Rewrites" }).click();
  await loaded;
  await expect(page.getByRole("heading", { name: "Rewrites", exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.locator(".on")).toHaveCount(0);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Hi, I’m Parello." })).toBeVisible();
});

test("Finish speech setup fits a narrow window and downloads each model with its own button", async ({ page }, testInfo) => {
  await installFixtures(page, 1, { speechReady: () => false, speakerPackMissing: true });
  const posts: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); });
  await page.setViewportSize({ width: 720, height: 540 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Finish speech setup" }).click();
  await expect(page.getByRole("heading", { name: "Finish speech setup" })).toBeFocused();
  const download = page.getByRole("button", { name: "Download speech model · 2.5 GB" });
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme);
    await expect(download).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`first-run-narrow-${scheme}.png`) });
  }
  await page.getByRole("button", { name: "Download speaker labels" }).click();
  await download.click();
  // The screen stays and follows the download.
  await expect(page.getByRole("heading", { name: "Finish speech setup" })).toBeFocused();
  await expect(page.getByRole("progressbar", { name: "Speech model download" })).toBeVisible();
  await page.getByRole("button", { name: "Continue in background" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Speech model download" })).toBeVisible();
  expect(posts.filter((path) => path.startsWith("/api/models/")).sort()).toEqual(["/api/models/dictation/download", "/api/models/speakers/download"]);
});

test("shortcut practice only shows results for the focused field and can be skipped mid-hold", async ({ page }) => {
  await installFixtures(page, 0, { speechReady: () => true });
  let rejectFinish = true;
  await page.route("**/api/dictation-preferences", (route) => {
    if (rejectFinish && route.request().method() === "POST") {
      return route.fulfill({ status: 503, json: { detail: "Setup could not be saved." } });
    }
    return route.fallback();
  });
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
      shortcuts: { key: "right_option", label: "Right Option", running: true, error: null },
      audio_devices: [], selected_audio_device_id: null,
    };
    const actions: { type: string; armId?: string }[] = [];
    Object.defineProperty(window, "practiceTestActions", { value: actions });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { parello: { postMessage: async (action: { type: string; armId?: string }) => {
        if (action.type === "practice.arm" || action.type === "practice.disarm") actions.push(action);
        return { ok: true, value: snapshot };
      } } } },
    });
  });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const actions = () => page.evaluate(() => Reflect.get(window, "practiceTestActions") as { type: string; armId: string }[]);
  await page.getByRole("button", { name: "Let’s get started" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("textbox", { name: "Practice dictation" })).toBeFocused();
  await expect(page.locator(".on-listen")).toHaveText("Hold Right Option");
  const onboardingArm = (await actions()).at(-1)!.armId;
  await page.evaluate((id) => {
    window.dispatchEvent(new CustomEvent("parello:practice-result", { detail: { armId: id, text: "My first words." } }));
  }, onboardingArm);
  await expect(page.getByText("My first words.")).toBeVisible();
  await page.getByRole("button", { name: "Sounds right" }).click();
  await expect.poll(async () => (await actions()).at(-1)).toEqual({ type: "practice.disarm", armId: onboardingArm });
  await page.evaluate(() => { (Reflect.get(window, "practiceTestActions") as unknown[]).length = 0; });
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await page.getByRole("button", { name: "Open Parello" }).click();
  await expect(page.getByRole("alert")).toHaveText("Setup could not be saved.");
  rejectFinish = false;
  await page.getByRole("button", { name: "Show me around" }).click();
  await page.getByRole("button", { name: "Skip tour" }).click();
  await page.locator(".sidebar").getByRole("button", { name: "Dictation", exact: true }).click();
  const change = page.getByRole("button", { name: "Change dictation shortcut" });
  await expect(page.getByRole("textbox", { name: "Practice dictation" })).toHaveCount(0);
  await change.click();
  await expect(page.getByRole("dialog", { name: "Change dictation shortcut" })).toBeVisible();
  const field = page.getByRole("textbox", { name: "Practice dictation" });
  expect(await actions()).toEqual([]);
  await field.focus();
  await expect(page.getByText("Hold Right Option to practice.")).toBeVisible();
  const [{ armId }] = await actions();
  await page.evaluate((id) => {
    window.dispatchEvent(new CustomEvent("parello:practice-ready", { detail: { armId: id } }));
  }, armId);
  await expect(page.getByText("Listening…", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await expect.poll(actions).toEqual([{ type: "practice.arm", armId }, { type: "practice.disarm", armId }]);
  await expect(change).toBeFocused();
});

test("Transcribe has one language for recordings and files, apart from dictation, that survives reload", async ({ page }) => {
  await installFixtures(page, 1, { speechReady: () => true });
  let saved = { ...settings, language: "en", live_language: "auto" };
  await page.route(/\/api\/settings(?:\?|$)/, async (route) => {
    if (route.request().method() === "POST") saved = { ...saved, ...route.request().postDataJSON() };
    await route.fulfill({ json: saved });
  });
  await page.goto("/?view=transcribe");
  const transcribe = page.getByRole("region", { name: "New transcript" });
  await expect(transcribe.getByText("Parakeet TDT v3")).toHaveCount(0);
  const shared = transcribe.getByRole("combobox", { name: "Language" });
  await expect(shared).toHaveValue("auto");
  expect(saved.language).toBe("en");
  await shared.selectOption("de");
  await expect(shared).toHaveValue("de");
  await expect.poll(() => [saved.language, saved.live_language]).toEqual(["de", "de"]);

  await page.getByRole("button", { name: "Dictation", exact: true }).click();
  const language = page.getByRole("combobox", { name: "Language", exact: true });
  await expect(language).toHaveValue("auto");
  await language.selectOption("en");
  await expect(language).toHaveValue("en");
  await page.reload();
  await expect(language).toHaveValue("en");
  await page.getByRole("button", { name: "Transcribe", exact: true }).click();
  await expect(shared).toHaveValue("de");
});

test("Home observes a download accepted after Settings closes", async ({ page }) => {
  let ready = false;
  let acceptDownload!: () => void;
  const acceptance = new Promise<void>((resolve) => { acceptDownload = resolve; });
  await installFixtures(page, 1, { speechReady: () => ready, beforeSpeechDownload: () => acceptance });
  await page.goto("/");
  await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Models", exact: true }).click();
  const started = page.waitForRequest((request) => request.url().endsWith("/api/models/dictation/download"));
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await started;
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText("Parello needs its speech model before it can transcribe or dictate.")).toBeVisible();
  acceptDownload();
  await expect(page.getByRole("progressbar", { name: "Speech model download" })).toHaveAttribute("value", "0.5");
  ready = true;
  await expect(page.locator(".home-setup")).toHaveCount(0);
});

test("native meeting setup exposes microphone and system audio as independent choices", async ({ page }) => {
  await installFixtures(page, 1, { liveAvailable: true, liveCached: true });

  await page.goto("/?view=transcribe");
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
  const source = page.getByRole("combobox", { name: "Audio source" });
  await expect(source).toHaveValue("microphone");
  await source.selectOption("system");
  await expect(source).toHaveValue("system");
  await expect(page.getByText(/macOS may ask you to allow it/i)).toBeVisible();
});

test("Transcribe offers to record both sides while a call runs", async ({ page }) => {
  await installFixtures(page, 1, { liveAvailable: true, liveCached: true });
  await page.addInitScript(() => {
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { parello: {
      postMessage: async ({ type }: { type: string }) => ({
        ok: true,
        value: type === "call.check" ? { active: true } : {
          permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
          shortcuts: { key: "fn", label: "fn", running: true, error: null },
          audio_devices: [],
          selected_audio_device_id: null,
        },
      }),
    } } } });
  });

  await page.goto("/?view=transcribe");
  const source = page.getByRole("combobox", { name: "Audio source" });
  const card = page.getByRole("region", { name: "Live recording" });
  const offer = card.locator(".tnew__call");
  for (const size of [null, { width: 760, height: 700 }]) {
    if (size) await page.setViewportSize(size);
    await expect(offer.getByRole("button", { name: "Record both" })).toBeVisible();
    const [box, select, outer] = await Promise.all([offer, source, card].map(async (part) => (await part.boundingBox())!));
    expect(box.y).toBeGreaterThanOrEqual(select.y + select.height);
    expect(box.x).toBeGreaterThanOrEqual(outer.x);
    expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
    expect(box.y + box.height).toBeLessThanOrEqual(outer.y + outer.height);
  }
  await source.selectOption("both");
  await expect(offer).toHaveCount(0);
});

test("Record from keeps the choice when the page is loaded again", async ({ page }) => {
  await installFixtures(page, 1, { liveAvailable: true, liveCached: true });
  // What the server keeps: a partial save is merged in, and the next page load reads it back.
  const store: Record<string, unknown> = { ...settings };
  const saves: unknown[] = [];
  await page.route((url) => url.pathname === "/api/settings", async (route) => {
    if (route.request().method() === "POST") {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      saves.push(patch);
      Object.assign(store, patch);
    }
    await route.fulfill({ json: store });
  });

  await page.goto("/?view=transcribe");
  const source = page.getByRole("combobox", { name: "Audio source" });
  await expect(source).toHaveValue("microphone");
  await source.selectOption("both");
  await expect.poll(() => saves).toEqual([{ meeting_sources: ["microphone", "system"] }]);
  await page.evaluate(() => localStorage.clear()); // the Mac app's web storage does not survive a restart
  await page.reload();
  await expect(source).toHaveValue("both");
});

test("live transcript stays readable during catch-up and supports bounded scrollback", async ({ page }) => {
  await installFixtures(page, 1, { liveAvailable: true, liveCached: true });
  await page.addInitScript(() => {
    const win = window as unknown as {
      __parelloSockets: Array<{
        receive: (message: unknown) => void;
        onmessage: ((event: MessageEvent) => void) | null;
      }>;
    };
    win.__parelloSockets = [];
    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "";
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor(url: string) {
        if (url.includes("/api/live")) win.__parelloSockets.push(this);
        queueMicrotask(() => {
          this.readyState = FakeWebSocket.OPEN;
          this.onopen?.({} as Event);
        });
      }
      send(data: string | ArrayBuffer) {
        if (typeof data !== "string") return;
        const message = JSON.parse(data);
        if (message.type === "start") {
          queueMicrotask(() => {
            this.receive({ type: "capture_ready", session_id: "native-meeting", source_ids: ["microphone"],
              protocol: 2, capture_epoch: "native-epoch", resumed: false,
              next_sequences: { microphone: 0 } });
          });
        }
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED;
        queueMicrotask(() => this.onclose?.({} as CloseEvent));
      }
      receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent); }
    }
    Object.defineProperty(window, "WebSocket", { configurable: true, value: FakeWebSocket });
  });

  await page.goto("/?view=transcribe");
  await page.getByRole("button", { name: "Start recording", exact: true }).click();
  await expect(page.locator(".rec-live")).toBeVisible();
  const liveStatus = page.locator(".rec-live__note");
  await expect(liveStatus).toContainText("Live text is getting ready…");

  const sidebar = page.locator(".sidebar");
  await sidebar.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await expect(page.locator(".lp-title")).toHaveText("Live recording");
  await expect(page.getByRole("button", { name: "Stop and transcribe" })).toBeEnabled();
  await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop and transcribe" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: "Parello", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Recording \d+:\d{2} · Return/ })).toBeVisible();
  await page.getByRole("button", { name: /Recording \d+:\d{2} · Return/ }).click();
  await expect(page.locator(".rec-live")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop and transcribe" })).toBeEnabled();

  await page.evaluate(() => {
    const win = window as unknown as { __parelloSockets: Array<{ receive: (message: unknown) => void }> };
    win.__parelloSockets[0].receive({ type: "ready", backend: "parakeet", model: "fixture" });
  });
  await expect(liveStatus).toBeEmpty();
  await page.evaluate(() => {
    const win = window as unknown as { __parelloSockets: Array<{ receive: (message: unknown) => void }> };
    win.__parelloSockets[0].receive({
      type: "partial", replace_from: 0, lag_seconds: 4.25,
      segments: Array.from({ length: 250 }, (_, index) => ({
        id: `live-${index}`, start: index, end: index + 1,
        text: `Sentence ${index}. `, state: "committed",
      })),
    });
  });

  await expect(liveStatus).toContainText("Catching up · 4.3 s behind");
  const lines = page.locator(".rec-live__text p");
  await expect(lines).toHaveCount(100);
  await expect(page.getByText("Sentence 249.")).toBeInViewport();
  await page.getByRole("button", { name: "Show earlier transcript" }).click();
  await expect(lines).toHaveCount(200);
  await page.getByRole("button", { name: "Return to live" }).click();
  await expect(lines).toHaveCount(100);
  await expect(page.getByText("Sentence 249.")).toBeInViewport();
  // A dropped file must not open in place of the app and end the recording.
  expect(await page.locator(".rec-live").evaluate((card) => ["dragover", "drop"].map((type) => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "a.wav"));
    return card.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
  }))).toEqual([false, false]);

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.locator(".rec-live__state")).toHaveText("Paused");
  await sidebar.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.getByRole("button", { name: /Paused \d+:\d{2} · Return/ })).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByRole("button", { name: /Recording \d+:\d{2} · Return/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop and transcribe" })).toBeEnabled();
});

test("queues a Meetings upload without speaker identification and explains the fallback", async ({ page }) => {
  let uploadBody = "";
  await installFixtures(page, 1, { mode: "both", diarizationAvailable: false });
  page.on("request", (request) => {
    if (request.url().endsWith("/api/jobs") && request.method() === "POST") {
      uploadBody = request.postData() ?? "";
    }
  });

  await page.goto("/?view=transcribe");
  await page.locator('input[type="file"]').setInputFiles({
    name: "meeting.wav", mimeType: "audio/wav", buffer: Buffer.from("synthetic fixture"),
  });

  await expect(page.locator(".meeting-actions__status")).toHaveText("File added to Transcribe, without speaker labels. You can download them in Settings › Models.");
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
  await expect.poll(() => uploadBody).toContain("meeting.wav");
  expect(uploadBody).not.toContain('name="mode"');
});

test("keeps a failed Meetings upload visible instead of navigating away", async ({ page }) => {
  await installFixtures(page);
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Local transcription service is unavailable." }),
      });
    } else {
      await route.fallback();
    }
  });

  await page.goto("/?view=transcribe");
  await page.locator('input[type="file"]').setInputFiles({
    name: "meeting.wav", mimeType: "audio/wav", buffer: Buffer.from("synthetic fixture"),
  });

  await expect(page.getByRole("alert")).toHaveText("meeting.wav could not be added: Local transcription service is unavailable.");
  await expect(page.getByRole("heading", { name: "Transcribe", exact: true })).toBeVisible();
});

test("preparation gates leave each ready Meetings path available", async ({ page }) => {
  await installFixtures(page, 1, { liveAvailable: true, liveCached: true, asrCached: false });
  await page.goto("/?view=transcribe");

  await expect(page.getByRole("status").filter({ hasText: "Parello needs its speech model first" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Finish speech setup" })).toBeVisible();
  await expect(page.locator('input[type="file"]')).toBeDisabled();
  await expect(page.getByRole("button", { name: "Start recording", exact: true })).toBeEnabled();
});

test("Settings Models prepares and cancels one shared meeting-model transfer", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/?view=dictation");

  await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Models", exact: true }).click();
  await expect(page.getByText("Apple M4 Pro · 24 GB memory · 312 GB free disk space")).toBeVisible();
  await expect(page.getByText("Speech model · Parakeet TDT v3")).toBeVisible();
  await expect(page.getByText("Needed to write down meetings and type what you dictate.")).toBeVisible();

  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel download" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel download" }).click();
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeVisible();
});

test("Settings shows the shared speech model in light and dark", async ({ page }) => {
  await installFixtures(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/?view=dictation");
  await page.locator(".sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Models", exact: true }).click();

  const model = page.getByText("Speech model · Parakeet TDT v3");
  await expect(model).toBeVisible();
  await expect(page.getByRole("button", { name: "Download", exact: true })).toHaveCount(1);

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark");
  await page.setViewportSize({ width: 540, height: 760 });
  await expect(model).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(540);
});

test("failed meeting refinement keeps the draft readable and retries into a new version", async ({ page }) => {
  const failedMeeting = {
    id: "failed-meeting",
    filename: "team-sync.wav",
    mode: "both",
    language: "de",
    detected_language: null,
    num_speakers: 2,
    status: "error",
    stage: "failed",
    stage_label: "Failed",
    indeterminate: false,
    error: "The final model stopped.",
    duration: 900,
    speakers: ["Anna", "Speaker 2"],
    created_at: 1_790_000_000,
    elapsed: 12,
    eta: null,
    progress: 0,
    outputs: [],
    cancellable: false,
    retryable: true,
    retry_of: null,
    brief_generating: false,
    origin: "live",
    asr_backend: "parakeet",
    asr_model: "parakeet-local",
    diarization_model: "speaker-local",
    live_backend: "parakeet",
    live_model: "parakeet-local",
    capture: null,
    log: [],
  };
  const retriedMeeting = {
    ...failedMeeting,
    id: "retry-meeting",
    status: "queued",
    stage: "queued",
    stage_label: "Waiting",
    error: null,
    retryable: false,
    retry_of: failedMeeting.id,
  };
  await installFixtures(page, 1, { jobs: { jobs: [failedMeeting] } });
  await page.route("**/api/jobs/failed-meeting", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify(failedMeeting),
  }));
  await page.route("**/api/jobs/failed-meeting/transcript", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ kind: "draft", lines: [
      { start: 0, end: 5, speaker: "Anna", text: "The draft is still here." },
    ], speakers: ["Anna"], file_name: "team-sync.live.json" }),
  }));
  await page.route("**/api/jobs/failed-meeting/retry", (route) => route.fulfill({
    status: 201, contentType: "application/json", body: JSON.stringify(retriedMeeting),
  }));
  await page.route("**/api/jobs/retry-meeting", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify(retriedMeeting),
  }));

  await page.goto("/?view=history");
  await page.locator(".trow").filter({ hasText: "team-sync.wav" }).click();
  await expect(page.getByText("The draft is still here.")).toBeVisible();
  await expect(page.getByText("The final model stopped. Your live draft is still here.")).toBeVisible();
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page).toHaveURL(/view=reader&job=retry-meeting/);
  await expect(page.getByText(/Waiting.*0% complete\./)).toBeVisible();
});

test("keeps the transcript inline and offers Open in Finder instead of downloads", async ({ page }) => {
  const job = {
    id: "meeting-1",
    filename: "Planning sync.wav",
    mode: "both",
    language: "de",
    detected_language: "de",
    num_speakers: null,
    status: "done",
    stage: "done",
    stage_label: "Done",
    indeterminate: false,
    error: null,
    duration: 120,
    speakers: ["Speaker 1"],
    created_at: Date.now() / 1000,
    elapsed: 5,
    eta: null,
    progress: 1,
    outputs: [
      { name: "meeting.txt", label: "Transcript", rank: 1, size: 80 },
      { name: "meeting.diarized.txt", label: "Speaker transcript", rank: 1, size: 140 },
      { name: "meeting.diarized.json", label: "Speaker transcript (JSON)", rank: 3, size: 400 },
    ],
    cancellable: false,
    brief_generating: false,
    origin: "upload",
    asr_backend: "parakeet",
    asr_model: "parakeet-local",
    diarization_model: "speaker-model",
    live_backend: null,
    live_model: null,
  };
  await installFixtures(page);
  await page.route("**/api/jobs/meeting-1", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(job),
  }));
  await page.route("**/api/jobs/meeting-1/transcript", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      kind: "diarized",
      speakers: ["Speaker 1"],
      lines: [{ start: 0, end: 2, speaker: "Speaker 1", text: "Für den nächsten Tag planen." }],
    }),
  }));
  await page.goto("/?view=reader&job=meeting-1");
  await expect(page.getByText("Für den nächsten Tag planen.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open in Finder" })).toBeVisible();
  await expect(page.getByText("Export", { exact: true })).toHaveCount(0);
});

test("keeps a live transcript visible until final refinement is ready", async ({ page }) => {
  let finalized = false;
  const liveJob = {
    id: "meeting-live",
    filename: "Planning sync.wav",
    mode: "transcribe",
    language: "en",
    detected_language: null,
    num_speakers: null,
    status: "running",
    stage: "transcribing",
    stage_label: "Transcribing",
    indeterminate: true,
    error: null,
    duration: 30,
    speakers: [],
    created_at: Date.now() / 1000,
    elapsed: 2,
    eta: null,
    progress: 0,
    outputs: [{ name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 200 }],
    cancellable: true,
    brief_generating: false,
    origin: "live",
    asr_backend: "parakeet",
    asr_model: "parakeet-tdt-0.6b-v3",
    diarization_model: null,
    live_backend: "parakeet",
    live_model: "parakeet-tdt-0.6b-v3",
    capture: null,
    log: [],
  };
  const finalJob = {
    ...liveJob,
    status: "done",
    stage: "done",
    stage_label: "Done",
    indeterminate: false,
    progress: 1,
    cancellable: false,
    outputs: [{ name: "meeting.live.json", label: "Live transcript (JSON)", rank: 9, size: 200 }],
  };
  await installFixtures(page);
  await page.route("**/api/jobs", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ jobs: [finalized ? finalJob : liveJob] }),
  }));
  await page.route("**/api/jobs/meeting-live", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(finalized ? finalJob : liveJob),
  }));
  await page.route("**/api/jobs/meeting-live/transcript**", (route) => {
    const version = new URL(route.request().url()).searchParams.get("version");
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(version === "draft"
        ? { kind: "draft", speakers: [], lines: [
          { start: 0, end: 4, speaker: null, text: "The live draft stays visible." },
        ] }
        : finalized
          ? { kind: "plain", speakers: [], lines: [
            { start: 0, end: 4, speaker: null, text: "The refined transcript is ready." },
          ] }
          : { kind: "live", speakers: [], lines: [
            { start: 0, end: 4, speaker: null, text: "The live draft stays visible." },
          ] }),
    });
  });

  await page.goto("/?view=reader&job=meeting-live");
  await expect(page.getByText("The live draft stays visible.")).toBeVisible();
  await expect(page.locator(".waiting")).toHaveCount(0);
  await expect(page.locator(".log-details .provenance")).toContainText("meeting-live");
  await expect(page.locator(".log-details")).not.toHaveAttribute("open", "");
  await expect(page.locator(".page-head .danger")).toHaveCount(0);
  await expect(page.getByText("Live transcript (JSON)")).toHaveCount(0);
  await expect(page.locator(".tabs")).toHaveCount(0);

  finalized = true;
  await expect(page.getByText("The refined transcript is ready.")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("The live draft stays visible.")).toHaveCount(0);
});

test("long reader keeps the selected version across search, keyboard seek and rename", async ({ page }) => {
  const outputs = [
    { name: "planning.diarized.txt", label: "Speaker transcript", rank: 1, size: 18_000 },
    { name: "planning.diarized.srt", label: "Subtitles with speakers", rank: 2, size: 20_000 },
    { name: "planning.diarized.json", label: "Speaker transcript (JSON)", rank: 3, size: 50_000 },
    { name: "planning.srt", label: "Subtitles", rank: 7, size: 19_000 },
    { name: "planning.vtt", label: "WebVTT", rank: 8, size: 19_000 },
    { name: "planning.meta.json", label: "Run metadata", rank: 10, size: 1_000 },
  ];
  const baseJob = {
    filename: "Planning session.wav",
    mode: "both",
    language: "de",
    detected_language: "de",
    num_speakers: 1,
    status: "done",
    stage: "done",
    stage_label: "Done",
    indeterminate: false,
    error: null,
    duration: 3_605,
    speakers: ["Speaker 1"],
    elapsed: 12,
    eta: null,
    progress: 1,
    outputs,
    cancellable: false,
    retryable: false,
    brief_generating: false,
    origin: "upload",
    asr_backend: "parakeet",
    asr_model: "parakeet-local",
    diarization_model: "speaker-local",
    live_backend: null,
    live_model: null,
    capture: null,
    log: [],
  };
  const firstVersion = {
    ...baseJob, id: "meeting-v1", created_at: 1_790_000_000, retry_of: null,
  };
  const selectedVersion = {
    ...baseJob, id: "meeting-v2", created_at: 1_790_000_100, retry_of: firstVersion.id,
  };
  let speakerRenamed = false;
  let renameRequest: unknown;
  const longLines = Array.from({ length: 721 }, (_, index) => ({
    start: index * 5,
    end: index * 5 + 4,
    speaker: speakerRenamed ? "Jörg" : "Speaker 1",
    text: index === 720 ? "Um eine Stunde: Grüße und Änderungen." : `Agenda item ${index}: next steps.`,
  }));

  await installFixtures(page, 1, { jobs: { jobs: [firstVersion, selectedVersion] } });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const win = window as unknown as { __readerSeek: number | null };
    win.__readerSeek = null;
    const currentTimes = new WeakMap<HTMLMediaElement, number>();
    Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
      configurable: true,
      get() { return currentTimes.get(this) ?? 0; },
      set(value: number) {
        currentTimes.set(this, value);
        win.__readerSeek = value;
        this.dispatchEvent(new Event("timeupdate"));
      },
    });
    Object.defineProperty(HTMLMediaElement.prototype, "play", {
      configurable: true,
      value: () => Promise.resolve(),
    });
  });
  await page.route("**/api/jobs/meeting-v1", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify(firstVersion),
  }));
  await page.route("**/api/jobs/meeting-v2", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify(selectedVersion),
  }));
  await page.route("**/api/jobs/meeting-v1/transcript", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ kind: "diarized", speakers: ["Speaker 1"], lines: [
      { start: 0, end: 2, speaker: "Speaker 1", text: "Earlier version." },
    ] }),
  }));
  await page.route("**/api/jobs/meeting-v2/transcript", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      kind: "diarized",
      speakers: [speakerRenamed ? "Jörg" : "Speaker 1"],
      lines: longLines.map((line) => ({ ...line, speaker: speakerRenamed ? "Jörg" : "Speaker 1" })),
    }),
  }));
  await page.route("**/api/jobs/meeting-v2/speakers", async (route) => {
    renameRequest = route.request().postDataJSON();
    speakerRenamed = true;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, speakers: ["Jörg"] }) });
  });

  await page.setViewportSize({ width: 1350, height: 850 });
  await page.goto("/?view=reader&job=meeting-v1");
  await expect(page.getByText("Earlier version.")).toBeVisible();
  await page.getByLabel("Transcript version").selectOption("meeting-v2");
  await expect(page).toHaveURL(/view=reader&job=meeting-v2/);
  await expect(page.getByText("Um eine Stunde: Grüße und Änderungen.")).toBeVisible();
  await expect(page.locator(".script .ln")).toHaveCount(721);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Find in transcript" }).click();
  await page.getByPlaceholder("Find in transcript").fill("Grüße");
  const targetLine = page.locator('.script .ln[data-i="720"]');
  await expect(targetLine).toBeVisible();
  const seek = targetLine.getByRole("button", { name: /^Seek to / });
  await seek.focus();
  await seek.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __readerSeek: number | null }).__readerSeek))
    .toBe(3_600);
  await expect(targetLine).toHaveClass(/\bis-playing\b/);

  await page.getByRole("button", { name: "Speaker 1", exact: true }).click();
  const rename = page.getByRole("textbox", { name: "Speaker name" });
  await rename.fill("Jörg");
  await rename.press("Enter");
  await expect(page.getByRole("button", { name: "Jörg", exact: true })).toBeVisible();
  expect(renameRequest).toEqual({ names: { "Speaker 1": "Jörg" } });
  await expect(seek).toHaveAccessibleName("Seek to 1:00:00");
  await expect(targetLine).toContainText("Jörg");

  await expect(page.getByRole("button", { name: "Open in Finder" })).toBeVisible();
  await expect(page.getByText("Export", { exact: true })).toHaveCount(0);
});

test("reader shows loading and offline retry before confirming an empty transcript", async ({ page }) => {
  const job = {
    id: "empty-meeting",
    filename: "Empty meeting.wav",
    mode: "transcribe",
    language: "auto",
    detected_language: null,
    num_speakers: null,
    status: "done",
    stage: "done",
    stage_label: "Done",
    indeterminate: false,
    error: null,
    duration: 0,
    speakers: [],
    created_at: 1_790_000_000,
    elapsed: 0,
    eta: null,
    progress: 1,
    outputs: [],
    cancellable: false,
    brief_generating: false,
    origin: "upload",
    asr_backend: "parakeet",
    asr_model: "parakeet-local",
    diarization_model: null,
    live_backend: null,
    live_model: null,
  };
  let attempt = 0;
  let signalStarted!: () => void;
  let releaseFirst!: () => void;
  const firstRequestStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
  await installFixtures(page, 1, { jobs: { jobs: [job] } });
  await page.route("**/api/jobs/empty-meeting", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify(job),
  }));
  await page.route("**/api/jobs/empty-meeting/transcript", async (route) => {
    attempt += 1;
    if (attempt === 1) {
      signalStarted();
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      await route.abort("failed");
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ kind: "none", lines: [], speakers: [] }),
    });
  });

  await page.goto("/?view=reader&job=empty-meeting");
  await firstRequestStarted;
  await expect(page.getByLabel("Loading transcript")).toBeVisible();
  releaseFirst();
  await expect(page.getByRole("alert")).toContainText("Could not load the transcript");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("No saved transcript yet.")).toBeVisible();
  expect(attempt).toBe(2);
});

test("copies the full transcript and opens its folder in Finder", async ({ page }) => {
  const job = {
    id: "meeting-1",
    filename: "Planning sync.wav",
    mode: "both",
    language: "de",
    detected_language: "de",
    num_speakers: null,
    status: "done",
    stage: "done",
    stage_label: "Done",
    indeterminate: false,
    error: null,
    duration: 120,
    speakers: ["Speaker 1", "Speaker 2"],
    created_at: Date.now() / 1000,
    elapsed: 5,
    eta: null,
    progress: 1,
    outputs: [
      { name: "meeting.txt", label: "Transcript", rank: 1, size: 80 },
      { name: "meeting.diarized.txt", label: "Speaker transcript", rank: 1, size: 140 },
    ],
    cancellable: false,
    brief_generating: false,
    origin: "upload",
    asr_backend: "parakeet",
    asr_model: "parakeet-local",
    diarization_model: "speaker-model",
    live_backend: null,
    live_model: null,
  };
  await installFixtures(page);
  await page.addInitScript(() => {
    const snapshot = {
      permissions: { microphone: "granted", accessibility: "granted", input_monitoring: "not_required" },
      shortcuts: { key: "fn", label: "fn", running: true, error: null },
      audio_devices: [],
      selected_audio_device_id: null,
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => localStorage.setItem("copied-transcript", text) },
    });
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          parello: {
            postMessage: async (action: unknown) => {
              sessionStorage.setItem("native-action", JSON.stringify(action));
              return { ok: true, value: snapshot };
            },
          },
        },
      },
    });
  });
  await page.route("**/api/jobs/meeting-1", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(job),
  }));
  await page.route("**/api/jobs/meeting-1/transcript", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      kind: "diarized",
      speakers: ["Speaker 1", "Speaker 2"],
      lines: [
        { start: 0, end: 2, speaker: "Speaker 1", text: "Für den nächsten Tag planen." },
        { start: 3, end: 4, speaker: "Speaker 2", text: "We will meet tomorrow." },
      ],
    }),
  }));

  await page.goto("/?view=reader&job=meeting-1");
  await expect(page.getByText("Für den nächsten Tag planen.")).toBeVisible();
  await page.getByRole("button", { name: "Find in transcript" }).click();
  await page.getByPlaceholder("Find in transcript").fill("Für den nächsten Tag");
  await expect(page.locator(".script .ln.is-dim")).toHaveCount(1);

  await page.getByRole("button", { name: "Copy transcript" }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("copied-transcript")))
    .toBe("Speaker 1: Für den nächsten Tag planen.\nSpeaker 2: We will meet tomorrow.");

  await page.getByRole("button", { name: "Open in Finder" }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("native-action")))
    .toBe(JSON.stringify({ type: "folder.reveal", jobID: "meeting-1" }));

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new DOMException("Clipboard denied", "NotAllowedError"); } },
    });
  });
  await page.getByRole("button", { name: /^(Copy transcript|Copied)$/ }).click();
  await expect(page.getByRole("alert")).toHaveText("Could not copy. Select the text and copy it manually.");
  // The search only fades lines, so the whole text can still be selected.
  await expect(page.getByPlaceholder("Find in transcript")).toHaveValue("Für den nächsten Tag");
  await expect(page.getByText("We will meet tomorrow.")).toBeVisible();
});

test("clicking the parrot starts a sound and the parrot is not a tab stop", async ({ page }) => {
  await installFixtures(page);
  await page.addInitScript(() => {
    const counter = window as unknown as { parrotVoices: number };
    counter.parrotVoices = 0;
    const Real = window.AudioContext;
    window.AudioContext = class extends Real {
      createOscillator() { counter.parrotVoices += 1; return super.createOscillator(); }
    };
  });
  await page.goto("/");
  const parrot = page.locator(".sidebar img.parello-mark");
  await parrot.click();
  expect(await page.evaluate(() => (window as unknown as { parrotVoices: number }).parrotVoices)).toBeGreaterThan(0);
  expect(await parrot.evaluate((mark) => (mark as HTMLElement).tabIndex)).toBe(-1);
});

test("a select shows its focus ring for the keyboard, not under the list the mouse opens", async ({ page }) => {
  await installFixtures(page, 1, { speechReady: () => true });
  await page.goto("/?view=transcribe");
  const select = page.getByRole("combobox", { name: "Audio source" });
  const ring = () => select.evaluate((el) => { const css = getComputedStyle(el); return [css.outlineStyle, css.boxShadow]; });
  await select.dispatchEvent("pointerdown");
  await select.focus();
  await expect.poll(ring).toEqual(["none", "none"]);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(select).toBeFocused();
  await expect.poll(async () => (await ring())[0]).toBe("solid");
});

const TOUR = [
  { title: "This is Home", lit: ['.sidebar [aria-current="page"]', ".home-week, .home-note, .home-day:nth-child(2) li:nth-child(-n+3)"] },
  { title: "Record a meeting", lit: ['.sidebar [aria-current="page"]', ".tnew__card"] },
  { title: "Dictate anywhere", lit: ['.sidebar [aria-current="page"]', ".dc-shortcut"] },
  { title: "Make it yours", lit: [".navgroup"] },
  { title: "The Flow Bar", lit: [] },
  { title: "Settings", lit: [".sidebar-footer .navitem"] },
];

async function openOnboardingEnd(page: Page) {
  await installFixtures(page, 0, { speechReady: () => true });
  await page.addInitScript(() => sessionStorage.setItem("parello.onboarding", "6"));
  await page.goto("/");
}

test("Show me around walks through the six stops and ends on Home", async ({ page }) => {
  await openOnboardingEnd(page);
  await page.getByRole("button", { name: "Show me around" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  for (const [i, { title }] of TOUR.entries()) {
    await expect(page.getByRole("dialog", { name: title })).toBeVisible();
    await expect(page.getByRole("button", { name: i < TOUR.length - 1 ? "Next" : "Done" })).toBeFocused();
    await page.getByRole("button", { name: i < TOUR.length - 1 ? "Next" : "Done" }).click();
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.locator(".sidebar").getByRole("button", { name: "Home", exact: true })).toBeFocused();
  const calls = await page.evaluate(() => Reflect.get(window, "flowBarCalls") as boolean[]);
  expect([calls[0], calls.at(-1), calls.filter((active) => !active).length]).toEqual([true, false, 1]);
});

test("Open Parello opens the app without the tour", async ({ page }) => {
  await openOnboardingEnd(page);
  await page.getByRole("button", { name: "Open Parello" }).click();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.locator(".on, .on-home")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the tour starts again from Settings, and Escape gives the page back", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/");
  const sidebar = page.locator(".sidebar");
  await sidebar.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Start the tour" }).click();
  await expect(page.getByRole("dialog", { name: "This is Home" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Good / })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Next" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dictation", exact: true })).toBeVisible();
});

for (const [width, height] of [[1512, 949], [960, 640], [760, 540]]) {
  test(`every stop of the tour lights its place and keeps the card in a ${width}x${height} window`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    // Ten recordings make Home longer than the smaller windows.
    const jobs = Array.from({ length: 10 }, (_, i) => ({ id: `meeting-${i}`, filename: `meeting-${i}.m4a`, status: "done", stage: "done",
      origin: "upload", duration: 600, speakers: [], outputs: [], created_at: Date.now() / 1000 - i }));
    await installFixtures(page, 1, { speechReady: () => true, jobs: { jobs } });
    await page.addInitScript(([w, h]) => Object.assign(window, { flowBarBox: { x: w / 2 - 100, y: h - 86, width: 200, height: 68 } }), [width, height]);
    await page.goto("/");
    // Every frame in which the card is painted somewhere else than where it was put.
    await page.evaluate(() => {
      const astray: string[] = [];
      Object.assign(window, { astray });
      requestAnimationFrame(function look() {
        const card = document.querySelector<HTMLElement>(".tour__card");
        if (card) {
          const { left, top } = card.getBoundingClientRect(), x = parseFloat(card.style.left), y = parseFloat(card.style.top);
          if (Math.abs(left - x) > 1 || Math.abs(top - y) > 1) astray.push(`put at ${x},${y}, painted at ${left},${top}`);
        }
        requestAnimationFrame(look);
      });
    });
    await page.locator(".sidebar").getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Start the tour" }).click();
    for (const [i, { title, lit }] of TOUR.entries()) {
      await expect(page.getByRole("dialog", { name: title })).toBeVisible();
      // The page may still be moving, so look until everything is in its place.
      await expect(async () => {
        const problems = await page.evaluate(({ lit, wide }) => {
          const found: string[] = [];
          const rect = (node: Element) => node.getBoundingClientRect();
          const rings = [...document.querySelectorAll(".tour__ring")].map(rect);
          const want = lit.length ? lit.map((selector) => [...document.querySelectorAll(selector)].map(rect))
            : [[new DOMRect(innerWidth / 2 - 100, innerHeight - 86, 200, 68)]];
          if (rings.length !== want.length) return [`${rings.length} rings`];
          want.forEach((boxes, n) => {
            const edges = [Math.min(...boxes.map((b) => b.left)) - 6, Math.min(...boxes.map((b) => b.top)) - 6,
              Math.max(...boxes.map((b) => b.right)) + 6, Math.max(...boxes.map((b) => b.bottom)) + 6];
            const ring = rings[n], got = [ring.left, ring.top, ring.right, ring.bottom];
            if (edges.some((edge, k) => Math.abs(edge - got[k]) > 1)) found.push(`ring ${n}: ${got} for ${edges}`);
          });
          const inside = (b: DOMRect) => b.left >= -0.5 && b.top >= -0.5 && b.right <= innerWidth + 0.5 && b.bottom <= innerHeight + 0.5;
          for (const node of lit.filter((s) => /sidebar|navgroup/.test(s)).flatMap((s) => [...document.querySelectorAll(s)])) {
            if (!inside(rect(node))) found.push("the sidebar target is outside the window");
          }
          const card = rect(document.querySelector(".tour__card")!);
          if (!inside(card)) found.push("the card is outside the window");
          const underCard = (r: DOMRect) => r.left < card.right && r.right > card.left && r.top < card.bottom && r.bottom > card.top;
          if (wide && rings.some(underCard)) found.push("the card covers a ring");
          if ([...document.querySelectorAll(".tnew__record")].map(rect).some(underCard)) found.push("the card covers Start recording");
          const week = lit.some((s) => s.includes(".home-week")) && rect(document.querySelector(".home-week")!);
          if (week && (!inside(week) || underCard(week))) found.push("the week in numbers is out of sight");
          return found;
        }, { lit, wide: width === 1512 });
        expect(problems).toEqual([]);
      }).toPass({ timeout: 3000 });
      await page.screenshot({ path: testInfo.outputPath(`tour-${i + 1}.png`) });
      await page.getByRole("button", { name: i < TOUR.length - 1 ? "Next" : "Done" }).click();
    }
    expect(await page.evaluate(() => Reflect.get(window, "astray"))).toEqual([]);
  });
}
