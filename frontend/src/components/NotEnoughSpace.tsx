import { useState } from "react";

import { nativeBridge } from "../dictation/nativeBridge";
import { Alert } from "./ui/Alert";

/** Shown before a model download that does not fit on the disk. */
export function NotEnoughSpace({ model, children }: { model: string; children: string }) {
  const [error, setError] = useState("");
  async function showInFinder() {
    setError("");
    try { await nativeBridge.openOutputFolder(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Finder could not be opened."); }
  }
  return (
    <>
      <Alert tone="warn" title={`Not enough space for ${model}`}
             actions={<button className="fb-btn is-primary" type="button" onClick={() => void showInFinder()}>Show in Finder</button>}>
        {children}
      </Alert>
      {error && <p className="list-caption is-error" role="alert">{error}</p>}
    </>
  );
}
