/** Every call to the backend, in one place.
 *
 *  `request` reproduces the error handling the old UI had inline: FastAPI puts
 *  its message in `detail`, and anything else becomes a plain sentence, so
 *  a caller can always show `err.message` and get something a person can read.
 */

import type {
  Brief, BriefTemplate, Capabilities, DictationCapabilities, DictionaryEntry, Insights, Job, Settings,
  LiveRecovery, LocalModelCheck, LocalModelInstall, LocalModelTest, MeetingModelRole, MeetingModels, ModelPreparation, ModelRole, ModelsOverview, Snippet, SpeakerPack, Transform, TransformList, Transcript,
} from "./types";
import type {
  DictationHistoryItem, DictationHistoryPage, DictationPreferences,
} from "./dictation/types";

export const LOCAL_AI_INSTALL_STARTED = "local-ai-install-started";

async function request<T>(path: string, init?: RequestInit, missingIsNull = false): Promise<T> {
  // WebKit says only "Load failed".
  const res = await fetch(path, init).catch((reason: unknown) => {
    throw reason instanceof TypeError ? new Error("Parello didn’t answer. Try again in a moment.") : reason;
  });
  if (missingIsNull && res.status === 404) return null as T;
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as { detail?: unknown }));
    throw new Error((typeof body.detail === "string" && body.detail) || `That didn’t work (error ${res.status}). Try again.`);
  }
  return res.status === 204 ? (null as T) : ((await res.json()) as T);
}

const asJson = (body: unknown, method: "POST" | "PUT" | "DELETE" = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const api = {
  capabilities: () => request<Capabilities>("/api/capabilities"),

  getSettings: () => request<Settings>("/api/settings"),
  updateSettings: (patch: Partial<Settings>) =>
    request<Settings>("/api/settings?partial=true", asJson(patch)),

  listDictionary: () =>
    request<{ entries: DictionaryEntry[] }>("/api/dictionary").then((r) => r.entries),
  addDictionaryEntry: (term: string, expansion: string | null) =>
    request<DictionaryEntry>("/api/dictionary", asJson({ term, expansion })),
  updateDictionaryEntry: (id: string, term: string, expansion: string | null, starred: boolean) =>
    request<DictionaryEntry>(`/api/dictionary/${encodeURIComponent(id)}`,
      asJson({ term, expansion, starred }, "PUT")),
  removeDictionaryEntry: (id: string) =>
    request<{ ok: boolean }>(`/api/dictionary/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }),

  listSnippets: () =>
    request<{ snippets: Snippet[] }>("/api/snippets").then((r) => r.snippets),
  addSnippet: (trigger: string, body: string) =>
    request<Snippet>("/api/snippets", asJson({ trigger, body })),
  updateSnippet: (id: string, trigger: string, body: string) =>
    request<Snippet>(`/api/snippets/${encodeURIComponent(id)}`, asJson({ trigger, body }, "PUT")),
  removeSnippet: (id: string) =>
    request<{ ok: boolean }>(`/api/snippets/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }),

  insights: () => request<Insights>("/api/insights"),

  listDictationHistory: ({ query = "", before, limit = 25 }: {
    query?: string;
    before?: string;
    limit?: number;
  } = {}) => {
    const params = new URLSearchParams({ query, limit: String(limit) });
    if (before) params.set("before", before);
    return request<DictationHistoryPage>(`/api/dictation-history?${params.toString()}`);
  },
  getDictationPreferences: () => request<DictationPreferences>("/api/dictation-preferences"),
  getDictationModelDownload: () => request<ModelPreparation>("/api/dictation-models/download"),
  downloadDictationModel: (backend: string) => request<ModelPreparation>("/api/dictation-models/download", asJson({ backend })),
  getMeetingModels: () => request<MeetingModels>("/api/meeting-models"),
  prepareMeetingModel: (role: MeetingModelRole) =>
    request<ModelPreparation>("/api/meeting-models/download", asJson({ role })),
  getSpeakerPack: () => request<SpeakerPack>("/api/models/speakers"),
  downloadSpeakerPack: () =>
    request<SpeakerPack>("/api/models/speakers/download", asJson({})),
  getModels: (includeCatalog = false) =>
    request<ModelsOverview>(`/api/models${includeCatalog ? "?include_catalog=true" : ""}`),
  setModel: (role: ModelRole, model: string, family?: string, library?: { readyOnly?: boolean }) =>
    request<ModelsOverview>(`/api/models/${role}${library ? "?include_catalog=true" : ""}`,
      asJson({ model, family, ready_only: library?.readyOnly }, "PUT")),
  testLocalModel: () => request<LocalModelTest>("/api/models/local_ai/test", asJson({})),
  checkLocalModel: (model: string) =>
    request<LocalModelCheck>("/api/models/local_ai/check", asJson({ model })),
  installLocalModel: async (model: string) => {
    const install = await request<LocalModelInstall>("/api/models/local_ai/install", asJson({ model }));
    // Whoever started it, the app shell shows the download on every page.
    window.dispatchEvent(new Event(LOCAL_AI_INSTALL_STARTED));
    return install;
  },
  getLocalInstall: () => request<LocalModelInstall>("/api/models/local_ai/install"),
  getLocalFreeSpace: () => request<{ free_disk_gb: number | null }>("/api/models/local_ai/free-space"),
  cancelLocalInstall: () => request<LocalModelInstall>("/api/models/local_ai/install", { method: "DELETE" }),
  downloadModel: (role: ModelRole | "live", model?: string) =>
    request<ModelPreparation>(`/api/models/${role}/download${model ? `?model=${encodeURIComponent(model)}` : ""}`, asJson({})),
  cancelModelPreparation: (requestId: string) =>
    request<ModelPreparation>("/api/model-preparation/cancel", asJson({ request_id: requestId })),
  updateDictationPreferences: (patch: Partial<DictationPreferences>) =>
    request<DictationPreferences>("/api/dictation-preferences", asJson(patch)),
  dictationCapabilities: () => request<DictationCapabilities>("/api/dictation-capabilities"),
  listTransforms: () => request<TransformList>("/api/transforms"),
  selectTransform: (transformId: string) =>
    request<{ selected_transform_id: string }>("/api/transforms/selection", asJson({
      transform_id: transformId,
    }, "PUT")),
  addTransform: (name: string, prompt: string) =>
    request<Transform>("/api/transforms", asJson({ name, prompt })),
  updateTransform: (id: string, name: string, prompt: string) =>
    request<Transform>(`/api/transforms/${encodeURIComponent(id)}`, asJson({ name, prompt }, "PUT")),
  resetTransform: (id: string) =>
    request<Transform>(`/api/transforms/${encodeURIComponent(id)}/reset`, { method: "POST" }),
  deleteTransform: (id: string, replacementId?: string) => {
    const query = replacementId ? `?replacement_id=${encodeURIComponent(replacementId)}` : "";
    return request<{ ok: boolean }>(`/api/transforms/${encodeURIComponent(id)}${query}`, {
      method: "DELETE",
    });
  },
  deleteDictationHistory: (id: string) =>
    request<null>(`/api/dictation-history/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }),
  retryDictationCleanup: (id: string) =>
    request<DictationHistoryItem>(`/api/dictation-history/${encodeURIComponent(id)}/cleanup`, {
      method: "POST",
    }),
  useOriginalDictation: (id: string) =>
    request<DictationHistoryItem>(`/api/dictation-history/${encodeURIComponent(id)}/use-original`, {
      method: "POST",
    }),

  useCleanedDictation: (id: string) =>
    request<DictationHistoryItem>(`/api/dictation-history/${encodeURIComponent(id)}/use-cleaned`, {
      method: "POST",
    }),

  listJobs: () => request<{ jobs: Job[] }>("/api/jobs").then((r) => r.jobs),
  listLiveRecoveries: () => request<{ sessions: LiveRecovery[] }>("/api/live/recoveries").then((r) => r.sessions),
  recoverLiveSession: (id: string) =>
    request<Job>(`/api/live/recoveries/${encodeURIComponent(id)}`, { method: "POST" }),
  discardLiveRecovery: (id: string) =>
    request<{ ok: boolean }>(`/api/live/recoveries/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getJob: (id: string) => request<Job>(`/api/jobs/${id}`),
  upload: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<Job>("/api/jobs", { method: "POST", body: form });
  },
  cancelJob: (id: string) =>
    request<{ ok: boolean }>(`/api/jobs/${id}/cancel`, { method: "POST" }),
  retryJob: (id: string, model?: string) =>
    request<Job>(`/api/jobs/${id}/retry`, model ? asJson({ model }) : { method: "POST" }),
  addSpeakerLabels: (id: string) =>
    request<Job>(`/api/jobs/${id}/retry`, asJson({ add_speaker_labels: true })),
  deleteJob: (id: string, withFiles: boolean) =>
    request<{ ok: boolean }>(`/api/jobs/${id}?files=${withFiles}`, { method: "DELETE" }),
  renameRecording: (id: string, title: string) =>
    request<{ ok: boolean; title: string }>(`/api/jobs/${id}/title`, asJson({ title })),

  transcript: (id: string, version?: "draft" | "polished") => request<Transcript>(
    `/api/jobs/${id}/transcript${version ? `?version=${version}` : ""}`,
  ),
  renameSpeakers: (id: string, names: Record<string, string>, allowMerge = false) =>
    request<{ ok: boolean; speakers: string[] }>(
      `/api/jobs/${id}/speakers`, asJson(allowMerge ? { names, allow_merge: true } : { names })),
  setLineSpeaker: (id: string, index: number, speaker: string) =>
    request<{ ok: boolean; speakers: string[] }>(`/api/jobs/${id}/speakers/line`, asJson({ index, speaker })),
  resetSpeakers: (id: string) =>
    request<{ ok: boolean; speakers: string[] }>(`/api/jobs/${id}/speakers/reset`, { method: "POST" }),

  audioUrl: (id: string) => `/api/jobs/${id}/audio`,

  // A brief can take well over a minute locally -- the caller is expected to
  // show its own "generating…" state rather than assume this resolves fast.
  generateBrief: (id: string, template?: string, language?: string) =>
    request<Brief>(`/api/jobs/${id}/brief`, template ? asJson({ template, language }) : { method: "POST" }),
  /** `generatedAt` names the brief the task belongs to; a rewritten one refuses the tick. */
  tickBriefTask: (id: string, key: string, done: boolean, generatedAt: string) =>
    request<Brief>(`/api/jobs/${id}/brief/tasks`, asJson({ key, done, generated_at: generatedAt })),
  fileText: (id: string, name: string) =>
    request<{ text: string }>(`/api/jobs/${id}/text/${encodeURIComponent(name)}`),
  polishTranscript: (id: string) => request<Transcript>(`/api/jobs/${id}/polish`, { method: "POST" }),
  undoPolish: (id: string) => request<{ ok: boolean }>(`/api/jobs/${id}/polish`, { method: "DELETE" }),
  listBriefTemplates: () => request<{ templates: BriefTemplate[] }>("/api/brief-templates"),
  addBriefTemplate: (name: string, prompt: string) =>
    request<BriefTemplate>("/api/brief-templates", asJson({ name, prompt })),
  updateBriefTemplate: (id: string, name: string, prompt: string) =>
    request<BriefTemplate>(`/api/brief-templates/${encodeURIComponent(id)}`, asJson({ name, prompt }, "PUT")),
  deleteBriefTemplate: (id: string) =>
    request<{ ok: boolean }>(`/api/brief-templates/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getBrief: (id: string) => request<Brief | null>(`/api/jobs/${id}/brief`, undefined, true),
};
