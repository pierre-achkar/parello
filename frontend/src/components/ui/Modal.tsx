import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  size?: "default" | "compact" | "sheet";
  children: ReactNode;
  className?: string;
  /** Replaces the close button in the header. */
  headerAction?: ReactNode;
}

interface ModalEntry {
  dialog: HTMLElement;
  backdrop: HTMLElement;
  depth: number;
  order: number;
}

const ModalDepthContext = createContext(0);
const modalStack: ModalEntry[] = [];
let modalOriginFocus: HTMLElement | null = null;
let modalOrder = 0;
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function sortModalStack() {
  modalStack.sort((left, right) => left.depth - right.depth || left.order - right.order);
  modalStack.forEach((entry, index) => {
    entry.backdrop.style.zIndex = String(800 + index);
    const active = index === modalStack.length - 1;
    entry.dialog.setAttribute("aria-modal", String(active));
    if (active) entry.dialog.removeAttribute("aria-hidden");
    else entry.dialog.setAttribute("aria-hidden", "true");
  });
}

function focusFirst(dialog: HTMLElement) {
  const preferred = dialog.querySelector<HTMLElement>("[data-autofocus]");
  if (preferred && !preferred.hasAttribute("disabled")) {
    preferred.focus();
    return;
  }
  const first = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
    .find((element) => !element.hasAttribute("hidden") && element.getAttribute("aria-hidden") !== "true");
  (first ?? dialog).focus();
}

function topDialog() {
  sortModalStack();
  return modalStack.at(-1)?.dialog ?? null;
}

export function Modal({ open, onClose, title, size = "default", children, className, headerAction }: Props) {
  const sheet = size === "sheet";
  const depth = useContext(ModalDepthContext);
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    const dialog = dialogRef.current;
    const backdrop = backdropRef.current;
    if (!dialog || !backdrop) return;
    const activeDialog: HTMLElement = dialog;
    const activeBackdrop: HTMLDivElement = backdrop;

    const activeElement = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    previousFocusRef.current = activeElement;
    if (modalStack.length === 0) {
      modalOriginFocus = activeElement;
      // The page behind stays where it is, also sideways when its scroll bar goes.
      document.body.style.paddingRight = `${window.innerWidth - document.documentElement.clientWidth}px`;
      document.documentElement.style.overflow = "hidden";
    }
    const entry = { dialog: activeDialog, backdrop: activeBackdrop, depth, order: modalOrder++ };
    modalStack.push(entry);
    sortModalStack();
    if (topDialog() === activeDialog) focusFirst(activeDialog);

    function onKeyDown(event: KeyboardEvent) {
      if (topDialog() !== activeDialog) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const items = Array.from(activeDialog.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter((element) => !element.hasAttribute("hidden") && element.getAttribute("aria-hidden") !== "true");
      if (items.length === 0) {
        event.preventDefault();
        activeDialog.focus();
      } else if (event.shiftKey && (document.activeElement === items[0] || !activeDialog.contains(document.activeElement))) {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (!event.shiftKey && (document.activeElement === items[items.length - 1] || !activeDialog.contains(document.activeElement))) {
        event.preventDefault();
        items[0].focus();
      }
    }

    function onFocusIn(event: FocusEvent) {
      if (topDialog() !== activeDialog || activeDialog.contains(event.target as Node)) return;
      focusFirst(activeDialog);
    }

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      const index = modalStack.indexOf(entry);
      if (index >= 0) modalStack.splice(index, 1);
      sortModalStack();

      const nextDialog = topDialog();
      if (nextDialog) {
        if (previousFocusRef.current?.isConnected && nextDialog.contains(previousFocusRef.current)) {
          previousFocusRef.current.focus();
        } else {
          focusFirst(nextDialog);
        }
      } else {
        document.documentElement.style.overflow = document.body.style.paddingRight = "";
        const returnFocus = modalOriginFocus?.isConnected ? modalOriginFocus : previousFocusRef.current;
        modalOriginFocus = null;
        if (returnFocus?.isConnected) returnFocus.focus();
      }
    };
  }, [open, depth]);

  if (!open) return null;

  return createPortal(
    <ModalDepthContext.Provider value={depth + 1}>
      <div
        ref={backdropRef}
        className="flow-modal-backdrop"
        style={{ zIndex: 800 }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section
          ref={dialogRef}
          className={`flow-modal${size === "compact" ? " flow-modal--compact" : ""}${sheet ? " flow-modal--sheet" : ""}${className ? ` ${className}` : ""}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={sheet ? undefined : titleId}
          aria-label={sheet ? title : undefined}
          tabIndex={-1}
        >
          {!sheet && <header className="flow-modal__header">
            <h2 id={titleId} className="flow-modal__title">{title}</h2>
            {headerAction ?? (
              <button type="button" className="rt-icon is-small" aria-label={`Close ${title.toLowerCase()}`} onClick={onClose}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
              </button>
            )}
          </header>}
          <div className="flow-modal__content">{children}</div>
        </section>
      </div>
    </ModalDepthContext.Provider>,
    document.body,
  );
}
