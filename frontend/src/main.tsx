import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import "./styles/base.css";
import "./styles/views.css";
import "./styles/redesign.css";
import "./styles/onboarding.css";
import "./styles/tour.css";

// macOS draws a select's list as glass, and a focus ring under it shows through as smudges.
// So a select shows its ring only while the keyboard is in use (see base.css).
addEventListener("pointerdown", () => { document.documentElement.dataset.pointer = ""; }, true);
addEventListener("keydown", () => { delete document.documentElement.dataset.pointer; }, true);

// The web view opens a file that is dropped where nothing takes it, which would replace the app and end a recording.
for (const type of ["dragover", "drop"] as const) {
  addEventListener(type, (event) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
