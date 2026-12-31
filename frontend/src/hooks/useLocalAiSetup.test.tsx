import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { api, LOCAL_AI_INSTALL_STARTED } from "../api";
import { row } from "../components/modelsFixture";
import type { LocalModelInstall, ModelRow } from "../types";
import { useLocalAiSetup } from "./useLocalAiSetup";

const install = (patch: Partial<LocalModelInstall> = {}): LocalModelInstall =>
  ({ state: "idle", model: null, completed: 0, total: 0, message: "", ...patch });
const localRow = row("local_ai");

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function startElsewhere(next: LocalModelInstall) {
  const read = vi.spyOn(api, "getLocalInstall").mockResolvedValue(install());
  const hook = renderHook(() => useLocalAiSetup(localRow, false));
  await waitFor(() => expect(read).toHaveBeenCalled());
  expect(hook.result.current.installing).toBe(false);
  read.mockResolvedValue(next);
  await act(async () => { window.dispatchEvent(new Event(LOCAL_AI_INSTALL_STARTED)); });
  return hook.result;
}

it("is called the local AI model, and says which one it is and how it fits this Mac", () => {
  vi.spyOn(api, "getLocalInstall").mockResolvedValue(install());
  const setup = (next?: ModelRow) => renderHook(() => useLocalAiSetup(next, false)).result.current;
  expect(setup(localRow).title).toBe("Local AI model");
  expect(setup(localRow).why).toBe("Qwen 3.5 4B, recommended for this Mac.");
  expect(setup({ ...localRow, recommended: { ...localRow.recommended, low_memory: true } }).why).toBe("Qwen 3.5 4B. May run slowly on this Mac.");
  expect(setup().why).toBe("");
});

it("picks up a download started on another screen", async () => {
  const result = await startElsewhere(install({ state: "downloading", model: "qwen3.5:4b", completed: 37, total: 100 }));
  expect(result.current).toMatchObject({ installing: true, downloading: true, percent: 37, progress: "Downloading… 37%", status: "Downloading… 37%" });
});

it("names another model, so the recommended one does not look like it downloads", async () => {
  const result = await startElsewhere(install({ state: "downloading", model: "smollm:135m", completed: 37, total: 100 }));
  expect(result.current.status).toBe("smollm:135m · Downloading… 37%");
});

it("finishes for any model, without calling the recommended one installed", async () => {
  const result = await startElsewhere(install({ state: "ready", model: "smollm:135m" }));
  expect(result.current).toMatchObject({ finished: true, installed: false });
});
