import type { ModelOption, ModelRole, ModelRow, ModelsOverview } from "../types";

const parakeet: ModelOption = {
  id: "mlx-community/parakeet-tdt-0.6b-v3", family: "parakeet", label: "Parakeet TDT v3",
  languages: "25 European languages",
  language_options: [{ code: "de", label: "German" }, { code: "en", label: "English" }], size_bytes: 2_500_000_000, size_label: "2.5 GB", custom: false,
  runtime_available: true, ready: false, disk_warning: null,
};
const parakeetV2: ModelOption = {
  id: "mlx-community/parakeet-tdt-0.6b-v2", family: "parakeet", label: "Parakeet TDT v2",
  languages: "English",
  language_options: [{ code: "de", label: "German" }, { code: "en", label: "English" }, { code: "ja", label: "Japanese" }], size_bytes: 1_500_000_000, size_label: "1.5 GB", custom: false,
  runtime_available: true, ready: true, disk_warning: null,
};

export function row(role: ModelRole, patch: Partial<ModelRow> = {}): ModelRow {
  const titles = { dictation: "Dictation speech", meeting: "Meeting transcription", local_ai: "Local AI model" };
  const options = role === "local_ai"
    ? [{ ...parakeet, id: "qwen3.5:4b", family: "ollama", label: "Qwen 3.5 4B (Ollama)", ready: null, size_label: null }]
    : [{ ...parakeet }, { ...parakeetV2 }];
  return {
    role, title: titles[role],
    recommended: { model: options[0].id, reason: "Recommended: fastest and keeps English and German when you switch." },
    selected: null, effective: { model: options[0].id, family: options[0].family }, options,
    ready: options[0].ready, ...(role === "local_ai" ? { cleanup_enabled: true } : {}),
    ...(role === "meeting" ? { live_info: { model: parakeet.id, label: parakeet.label, size_label: "2.5 GB", size_bytes: 2_500_000_000, language_options: parakeet.language_options, runtime_available: true, ready: false, disk_warning: null } } : {}),
    ...patch,
  };
}

export function overview(patch: Partial<ModelsOverview> = {}, rows: Partial<Record<ModelRole, Partial<ModelRow>>> = {}): ModelsOverview {
  return {
    machine: { chip: "Apple M4 Pro", memory_gb: 24, free_disk_gb: 312 },
    roles: (["dictation", "meeting", "local_ai"] as ModelRole[]).map((role) => row(role, rows[role])),
    operation: { status: "idle", backend: null, model: null, error: null, phase: "idle", request_id: null },
    ...patch,
  };
}
