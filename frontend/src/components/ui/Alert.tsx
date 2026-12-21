import type { ReactNode } from "react";
import { ErrorIcon, WarnIcon } from "../../icons";

export function Alert({ tone, title, actions, children }: { tone: "error" | "warn"; title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className={`alert alert--${tone}`} role={tone === "error" ? "alert" : "status"}>
      <span className="alert__icon">{tone === "error" ? <ErrorIcon /> : <WarnIcon />}</span>
      <span className="alert__body">
        <span className="alert__title">{title}</span>
        <span className="alert__text">{children}</span>
      </span>
      {actions && <div className="alert__actions">{actions}</div>}
    </div>
  );
}
