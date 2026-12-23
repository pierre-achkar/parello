import { useEffect, useRef, type ReactNode } from "react";

import { BookIcon, GearIcon, HomeIcon, ListIcon, Logo, MicIcon, SnippetIcon, TransformIcon, WaveformIcon } from "../icons";
import type { View } from "../hooks/useRoute";

const PRIMARY: [View, string, typeof MicIcon][] = [
  ["home", "Home", HomeIcon],
  ["meetings", "Transcribe", WaveformIcon],
  ["dictation", "Dictation", MicIcon],
];

const TOOLS: [View, string, typeof MicIcon][] = [
  ["dictionary", "Vocabulary", BookIcon],
  ["snippets", "Inserts", SnippetIcon],
  ["transforms", "Rewrites", TransformIcon],
  ["templates", "Templates", ListIcon],
];

interface Props {
  view: View;
  recording?: boolean;
  paused?: boolean;
  onNavigate: (view: View) => void;
  /** Work running in the background, above Settings. */
  status?: ReactNode;
}

export function Sidebar({ view, recording = false, paused = false, onNavigate, status }: Props) {
  const active = view === "reader" ? "meetings" : view;

  // In a narrow window the navigation is a bar that scrolls sideways.
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const showCurrent = () => {
      const nav = bar.current!;
      const { left, right } = nav.getBoundingClientRect();
      const current = nav.querySelector('[aria-current="page"]')!.getBoundingClientRect();
      nav.scrollLeft += Math.min(0, current.left - left) || Math.max(0, current.right - right);
    };
    showCurrent();
    window.addEventListener("resize", showCurrent);
    return () => window.removeEventListener("resize", showCurrent);
  }, [active]);

  const item = ([key, label, Icon]: [View, string, typeof MicIcon]) => (
    <button
      type="button"
      key={key}
      className={`navitem${active === key ? " active" : ""}`}
      aria-current={active === key ? "page" : undefined}
      onClick={() => onNavigate(key)}
    >
      <Icon />
      {label}
      {key === "meetings" && recording && (
        <span className={`recording-dot${paused ? " is-paused" : ""}`} role="img" aria-label={paused ? "Recording paused" : "Recording"} />
      )}
    </button>
  );

  return (
    <aside className="sidebar">
      <button type="button" className="brand" title="Parello" onClick={() => onNavigate("home")}>
        <Logo />
        <span>Parello</span>
      </button>
      <nav ref={bar} className="sidebar-nav" aria-label="Parello">
        <div className="navlist">{PRIMARY.map(item)}</div>
        <div className="navgroup" role="group" aria-label="Tools">
          <div className="navlabel">Tools</div>
          <div className="navlist">{TOOLS.map(item)}</div>
        </div>
        {status}
        <div className="sidebar-footer">{item(["settings", "Settings", GearIcon])}</div>
      </nav>
    </aside>
  );
}
