import { useEffect, useRef, useState, type FocusEvent } from "react";

export type PracticeStatus = "idle" | "arming" | "armed" | "preparing" | "listening" | "transcribing" | "done" | "failed";

interface Options {
  /** While true, the dictation shortcut belongs to this screen and types nowhere else. */
  enabled: boolean;
  onArm: (armId: string) => Promise<unknown>;
  onDisarm: (armId: string) => Promise<unknown>;
  onScope: (active: boolean) => Promise<unknown>;
}

const EVENTS: Record<string, PracticeStatus> = {
  "parello:practice-preparing": "preparing",
  "parello:practice-ready": "listening",
  "parello:practice-stopping": "transcribing",
  "parello:practice-result": "done",
  "parello:practice-error": "failed",
};

/** Practice with the real shortcut. It works while the field that gets `focus` and `blur` has the focus. */
export function usePractice({ enabled, onArm, onDisarm, onScope }: Options) {
  const [status, setStatus] = useState<PracticeStatus>("idle");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const field = useRef<HTMLElement | null>(null);
  const arm = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const onPracticeEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ armId?: string; text?: string; message?: string }>).detail;
      if (!arm.current || detail?.armId !== arm.current) return;
      const next = EVENTS[event.type];
      setStatus(next);
      setError(next === "failed" ? detail.message || "Couldn’t finish that dictation. Try again." : "");
      if (next === "done" && detail.text) setText(detail.text);
    };
    const release = () => {
      const id = arm.current;
      arm.current = null;
      if (id) void onDisarm(id).catch(() => {});
    };
    // Closing or reloading the window does not unmount React.
    const onPageHide = () => { release(); void onScope(false).catch(() => {}); };
    const blurField = () => field.current?.blur();
    for (const event of Object.keys(EVENTS)) window.addEventListener(event, onPracticeEvent);
    window.addEventListener("blur", blurField);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      for (const event of Object.keys(EVENTS)) window.removeEventListener(event, onPracticeEvent);
      window.removeEventListener("blur", blurField);
      window.removeEventListener("pagehide", onPageHide);
      release();
      setStatus("idle");
      setError("");
    };
  }, [enabled, onDisarm, onScope]);

  useEffect(() => {
    setReady(false);
    if (!enabled) return;
    let current = true;
    void onScope(true).then(() => {
      if (current) setReady(true);
    }).catch(() => {
      if (current) setError("Practice couldn’t start. Close this window and try again.");
    });
    return () => {
      current = false;
      void onScope(false).catch(() => {});
    };
  }, [enabled, onScope]);

  async function focus(event: FocusEvent<HTMLElement>) {
    field.current = event.currentTarget;
    const id = crypto.randomUUID();
    arm.current = id;
    setError("");
    setStatus("arming");
    try {
      await onArm(id);
      if (arm.current === id) setStatus((current) => current === "arming" ? "armed" : current);
    } catch (reason) {
      if (arm.current !== id) return;
      arm.current = null;
      field.current?.blur();
      setStatus("idle");
      setError(reason instanceof Error ? reason.message : "Focus this field again to practise.");
    }
  }

  async function blur() {
    const id = arm.current;
    arm.current = null;
    setStatus("idle");
    setError("");
    if (id) await onDisarm(id).catch(() => {});
  }

  return { status, text, error, ready, focus, blur };
}
