import { useEffect, useState } from "react";

import { nativeBridge } from "../dictation/nativeBridge";
import type { AppearanceMode } from "../dictation/types";

const isAppearanceMode = (value: string | null | undefined): value is AppearanceMode =>
  value === "system" || value === "light" || value === "dark";

declare global {
  interface Window {
    __PARELLO_APPEARANCE_MODE__?: AppearanceMode;
    __PARELLO_SET_APPEARANCE_MODE__?: (mode: AppearanceMode) => void;
  }
}

function initialAppearance(): AppearanceMode {
  if (typeof window === "undefined") return "system";
  return isAppearanceMode(window.__PARELLO_APPEARANCE_MODE__) ? window.__PARELLO_APPEARANCE_MODE__ : "system";
}

function applyAppearance(mode: AppearanceMode) {
  if (typeof window === "undefined") return;
  const root = document.documentElement;
  if (window.__PARELLO_SET_APPEARANCE_MODE__) {
    window.__PARELLO_SET_APPEARANCE_MODE__(mode);
    return;
  }
  root.dataset.appearance = mode;
  const followsDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.colorScheme = mode === "system" ? (followsDark ? "dark" : "light") : mode;
}

export function useAppearance() {
  const [mode, setMode] = useState<AppearanceMode>(initialAppearance);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    applyAppearance(mode);
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const updateSystemColor = () => {
      if (mode === "system") document.documentElement.dataset.colorScheme = media.matches ? "dark" : "light";
    };
    media.addEventListener?.("change", updateSystemColor);
    return () => media.removeEventListener?.("change", updateSystemColor);
  }, [mode]);

  /** Resolves to whether the choice was saved. */
  async function updateAppearance(next: AppearanceMode) {
    const previous = mode;
    setMode(next);
    applyAppearance(next);
    setError("");

    setSaving(true);
    try {
      const snapshot = await nativeBridge.updateAppearance(next);
      const confirmed = snapshot.appearance_mode;
      if (confirmed && isAppearanceMode(confirmed)) setMode(confirmed);
      return true;
    } catch {
      setMode(previous);
      applyAppearance(previous);
      setError("Appearance could not be saved. Your previous setting is still active.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  return { mode, saving, error, updateAppearance };
}
