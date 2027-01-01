import type { ReactNode } from "react";
import { ErrorIcon, WarnIcon } from "../../icons";

// "busy" is a wait, no problem; it is no live region, because its percent changes every second or two.
export function Alert({ tone, title, actions, children }: { tone: "error" | "warn" | "busy"; title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className={`alert alert--${tone}`} role={tone === "error" ? "alert" : tone === "warn" ? "status" : undefined}>
      <span className="alert__icon">{tone === "error" ? <ErrorIcon /> : tone === "warn" ? <WarnIcon /> : <span className="spinner" />}</span>
      <span className="alert__body">
        <span className="alert__title">{title}</span>
        <span className="alert__text">{children}</span>
      </span>
      {actions && <div className="alert__actions">{actions}</div>}
    </div>
  );
}
