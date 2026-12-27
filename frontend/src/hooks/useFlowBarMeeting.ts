/** Lets the native Flow Bar start, stop and mirror the meeting recording this window owns. */

import { useEffect, useRef } from "react";

import { nativeBridge } from "../dictation/nativeBridge";
import type { NativeMeetingState } from "../dictation/types";
import type { LiveState } from "./useLiveSession";
import type { QuietWarning } from "./useQuietStop";

interface Options {
  live: LiveState;
  /** Saved settings, passed to the Flow Bar and menu bar item. */
  reminder: boolean;
  indicator: boolean;
  /** Saved setting: offer to record when a call starts. Reported even while idle. */
  suggestion: boolean;
  /** Why recording cannot start right now (same guards as the Record button), or null. */
  startBlockedReason: string | null;
  /** `both`: microphone and system audio, whatever is saved. */
  onStart: (both: boolean) => void;
  onStop: () => void;
  onShowLive: () => void;
  /** No-speech warning: shown in the Flow Bar, which can send `keep`. */
  quiet?: QuietWarning | null;
  onKeep?: () => void;
}

function report(next: NativeMeetingState) {
  void nativeBridge.reportMeetingState(next).catch(() => {});
}

export function useFlowBarMeeting({ live, reminder, indicator, suggestion, startBlockedReason, onStart, onStop, onShowLive, quiet, onKeep }: Options) {
  const handlers = useRef({ live, startBlockedReason, onStart, onStop, onShowLive, onKeep });
  handlers.current = { live, startBlockedReason, onStart, onStop, onShowLive, onKeep };
  const wasActive = useRef(false);

  useEffect(() => {
    const onCommand = (event: Event) => {
      const action = (event as CustomEvent<{ action?: string }>).detail?.action;
      const current = handlers.current;
      if (action === "start" || action === "start-both") {
        if (current.live.active) return;
        if (current.startBlockedReason) report({ state: "error", message: current.startBlockedReason });
        else current.onStart(action === "start-both");
      } else if (action === "stop") current.onStop();
      else if (action === "show-live") current.onShowLive();
      else if (action === "keep") current.onKeep?.();
    };
    window.addEventListener("parello:meeting-command", onCommand);
    return () => window.removeEventListener("parello:meeting-command", onCommand);
  }, []);

  useEffect(() => {
    const { active, stopping, startedAt, pausedAt, notice } = live;
    if (active) {
      report(stopping ? { state: "stopping" } : { state: "recording", startedAt: startedAt || undefined, reminder, indicator, suggestion, paused: pausedAt !== null, quiet: quiet ? { stopsAt: quiet.stopsAt ?? undefined } : undefined });
    } else if (notice) {
      report({ state: "error", message: notice });
    } else if (wasActive.current) {
      report({ state: "idle" });
    }
    wasActive.current = active;
  }, [live.active, live.stopping, live.startedAt, live.pausedAt, live.notice, reminder, indicator, suggestion, quiet]); // eslint-disable-line react-hooks/exhaustive-deps
  // The flag must reach the app at startup, not only when a recording changes state.
  useEffect(() => {
    if (!handlers.current.live.active && !handlers.current.live.notice) report({ state: "idle", suggestion });
  }, [suggestion]); // eslint-disable-line react-hooks/exhaustive-deps
}
