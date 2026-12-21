/** Inline SVGs, so the UI has no icon-font or sprite dependency.
 *  All of them inherit `currentColor` and take their size from props. */

import { playParrot } from "./parrotSound";

type Props = { size?: number; className?: string };

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

const svg = (size: number, className: string | undefined, width: number, body: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className={className}
       strokeWidth={width} {...stroke}>{body}</svg>
);

export const Logo = ({ size = 22, className }: Props) => (
  <img
    src="/parrot-side.svg"
    alt=""
    aria-hidden="true"
    width={size}
    height={size}
    className={`parello-mark${className ? ` ${className}` : ""}`}
    // A small joke for mouse users; the mark stays decorative for keyboard and screen readers.
    onClick={(event) => {
      if (playParrot() && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        event.currentTarget.animate?.([{ transform: "rotate(0)" }, { transform: "rotate(-14deg) scale(1.1)" }, { transform: "rotate(8deg)" }, { transform: "rotate(0)" }], 320);
      }
    }}
  />
);

export const MicIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.7, <>
    <path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3z" />
    <path d="M19 11a7 7 0 0 1-14 0" />
    <path d="M12 18v3" />
  </>);

export const HomeIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-6v-7h-4v7H5a1 1 0 0 1-1-1V10z" /></>);

export const WaveformIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <path d="M3 12h2l2-5 3 10 3-12 3 8 2-4h3" />);

export const ListIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <>
    <path d="M8 6h13M8 12h13M8 18h13" />
    <path d="M3 6h.01M3 12h.01M3 18h.01" />
  </>);

export const ChartIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <path d="M4 19V13M10 19V5M16 19V10" />);

export const BookIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <>
    <path d="M6 4.5h9l3 3v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1z" />
    <path d="M9 9.5h6M9 13.5h6M9 17.5h3.5" />
  </>);

export const SnippetIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <>
    <path d="M6 3.5h8l4 4v13H6a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" />
    <path d="M14 3.5v4h4M8.5 12h7M8.5 16h7" />
  </>);

export const TransformIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <>
    <path d="m12 3 1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6L12 3z" />
    <path d="m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z" />
  </>);

export const GearIcon = ({ size = 18, className }: Props) =>
  svg(size, className, 1.8, <>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </>);

export const UploadIcon = ({ size = 26, className }: Props) =>
  svg(size, className, 1.7, <>
    <path d="M12 16V4M7 9l5-5 5 5" />
    <path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
  </>);

export const SearchIcon = ({ size = 14, className }: Props) =>
  svg(size, className, 2, <><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></>);

export const ChevLeft = ({ size = 14, className }: Props) =>
  svg(size, className, 2.4, <path d="M15 6l-6 6 6 6" />);

export const ChevRight = ({ size = 9, className }: Props) =>
  svg(size, className, 3, <path d="M9 6l6 6-6 6" />);

export const CloseIcon = ({ size = 14, className }: Props) =>
  svg(size, className, 2.2, <path d="M6 6l12 12M18 6L6 18" />);

export const ClockIcon = ({ size = 14, className }: Props) =>
  svg(size, className, 1.8, <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>);

export const CopyIcon = ({ size = 15, className }: Props) =>
  svg(size, className, 1.8, <>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V5a2 2 0 0 1 2-2h10" />
  </>);

export const TrashIcon = ({ size = 15, className }: Props) =>
  svg(size, className, 1.8, <>
    <path d="M4 7h16M10 11v6M14 11v6" />
    <path d="m6 7 .8 13h10.4L18 7M9 7V4h6v3" />
  </>);

export const PlusIcon = ({ size = 12, className }: Props) =>
  svg(size, className, 2.6, <path d="M12 5v14M5 12h14" />);

export const CheckIcon = ({ size = 12, className }: Props) =>
  svg(size, className, 2.6, <path d="M4 12l5 5L20 6" />);

export const ErrorIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true"><path d="M12 6v8" /><path d="M12 18.5v.01" /></svg>
);
/** Same exclamation mark as the error; the alert's colour tells them apart. */
export const WarnIcon = ErrorIcon;
