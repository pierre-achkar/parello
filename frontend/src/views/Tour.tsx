/** The tour after the onboarding: six stops, where the page goes dark, one place lights up and the parrot says what it is. */

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { Box } from "../dictation/types";
import type { View } from "../hooks/useRoute";

export interface TourProps {
  /** The page that shows right now, without Settings. */
  view: View;
  /** The user's own dictation shortcut, for example "fn". */
  shortcut: string;
  /** Without the speech model the shortcut and the Flow Bar do not work yet. */
  speechReady: boolean;
  onShow: (view: View) => void;
  /** Opens or closes the real Flow Bar. Answers with its place in the page, or null when it is not over the page. */
  onFlowBar: (active: boolean) => Promise<Box | null>;
  onEnd: () => void;
}

type Side = "below" | "above" | "right" | "left";
type Size = { width: number; height: number };

const PAD = 6;
const GAP = 16;
const NAV = '.sidebar [aria-current="page"]';

interface Stop {
  view: View;
  /** Each selector is one lit place, around everything it matches. The card stands beside the last one. */
  lit: string[];
  flowBar?: boolean;
  side: Side;
  title: string;
  text: (shortcut: string, speechReady: boolean) => ReactNode;
}

const SOON = "As soon as my speech model is ready,";

const STOPS: Stop[] = [
  // Of a long list only the first rows, so that the numbers stay in the window with them.
  { view: "home", lit: [NAV, ".home-week, .home-note, .home-day:nth-child(2) li:nth-child(-n+3)"], side: "below", title: "This is Home",
    text: () => "You’ll see your week in numbers here, and below it your latest recordings and dictations. Click one to open it." },
  { view: "meetings", lit: [NAV, ".tnew__card"], side: "below", title: "Record a meeting",
    text: () => "Press Start recording, or drop in a file you already have. On a call, choose Microphone + system so I hear everyone. The transcript appears on this page." },
  { view: "dictation", lit: [NAV, ".dc-shortcut"], side: "below", title: "Dictate anywhere",
    text: (shortcut, speechReady) => <>{speechReady ? "Hold" : `${SOON} hold`} <b>{shortcut}</b> in any app, talk, and let go. I type it where your cursor is. What you dictated is listed on this page.</> },
  { view: "home", lit: [".navgroup"], side: "right", title: "Make it yours",
    text: () => "Vocabulary fixes words I get wrong. Inserts turn a short phrase into text you saved. Rewrites and Templates shape your dictations and briefs." },
  { view: "home", lit: [], flowBar: true, side: "above", title: "The Flow Bar",
    text: (_, speechReady) => `${speechReady ? "This" : `${SOON} this`} small bar stays at the edge of your screen. Point at it to dictate or record without opening this window.` },
  { view: "home", lit: [".sidebar-footer .navitem"], side: "right", title: "Settings",
    text: () => "Models, permissions and the look of the app are here. You can take this tour again from Settings." },
];

/** Where the card goes: on the wanted side of the lit place if it fits there, and always inside the window. */
export function placeCard(anchor: Box, side: Side, card: Size, space: Size): { x: number; y: number } {
  const centred = anchor.x + anchor.width / 2 - card.width / 2;
  const at = {
    below: { x: centred, y: anchor.y + anchor.height + GAP },
    above: { x: centred, y: anchor.y - GAP - card.height },
    right: { x: anchor.x + anchor.width + GAP, y: anchor.y },
    left: { x: anchor.x - GAP - card.width, y: anchor.y },
  };
  const inside = (from: number, size: number, max: number) => from >= GAP && from + size <= max - GAP;
  const fits = (s: Side) => s === "below" || s === "above"
    ? inside(at[s].y, card.height, space.height) : inside(at[s].x, card.width, space.width);
  const free = ([side, "below", "above", "right", "left"] as const).find(fits);
  // No room on any side: the lower right corner, where the card hides the least.
  const { x, y } = free ? at[free] : { x: space.width, y: space.height };
  const clamp = (value: number, size: number, max: number) => Math.max(GAP, Math.min(value, max - size - GAP));
  return { x: clamp(x, card.width, space.width), y: clamp(y, card.height, space.height) };
}

/** One box around everything that has a size, 6px larger on every side. */
function around(rects: Box[]): Box | null {
  const real = rects.filter((r) => r.width > 0 && r.height > 0);
  if (!real.length) return null;
  const x = Math.min(...real.map((r) => r.x)) - PAD, y = Math.min(...real.map((r) => r.y)) - PAD;
  return { x, y, width: Math.max(...real.map((r) => r.x + r.width)) + PAD - x, height: Math.max(...real.map((r) => r.y + r.height)) + PAD - y };
}

export function Tour({ view, shortcut, speechReady, onShow, onFlowBar, onEnd }: TourProps) {
  const [index, setIndex] = useState(0);
  const stop = STOPS[index];
  const last = index === STOPS.length - 1;
  const dialog = useRef<HTMLDialogElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const id = useId().replace(/[^\w-]/g, "");
  /** The Flow Bar's place; undefined until it answers. */
  const [bar, setBar] = useState<Box | null | undefined>(undefined);
  const [layout, setLayout] = useState<{ lit: Box[]; x: number; y: number }>({ lit: [], x: 0, y: 0 });

  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    next.current!.focus();
    return () => {
      node.close();
      // Somewhere for the keyboard and VoiceOver to go on from.
      document.querySelector<HTMLElement>(NAV)?.focus();
    };
  }, []);
  // Back is gone on the first stop, and the focus with it.
  useLayoutEffect(() => { if (!dialog.current!.contains(document.activeElement)) next.current!.focus(); }, [index]);

  const page = useRef({ view, onShow });
  page.current = { view, onShow };
  // Before paint, and only when the stop changes, so that it never fights the user.
  useLayoutEffect(() => { if (page.current.view !== stop.view) page.current.onShow(stop.view); }, [stop.view]);

  const flowBar = useRef(onFlowBar);
  flowBar.current = onFlowBar;
  useEffect(() => {
    if (!stop.flowBar) return;
    let left = false;
    // Asked again, because the window or the bar may move. Never while the user is in another app: the bar would open there.
    const ask = () => {
      if (!document.hasFocus()) return;
      void flowBar.current(true).catch(() => null).then((box) => { if (!left) setBar(box); });
    };
    ask();
    const timer = window.setInterval(ask, 500);
    return () => {
      left = true;
      window.clearInterval(timer);
      setBar(undefined);
      void flowBar.current(false).catch(() => {});
    };
  }, [stop]);

  function measure() {
    if (stop.flowBar && bar === undefined) return; // nothing jumps through the middle while it opens
    const places = stop.flowBar ? [bar ? [bar] : []]
      : stop.lit.map((selector) => Array.from(document.querySelectorAll(selector), (node) => node.getBoundingClientRect()));
    const lit = places.map(around).filter((box) => box !== null);
    const size = card.current!.getBoundingClientRect();
    const space = { width: window.innerWidth, height: window.innerHeight };
    const anchor = lit.at(-1);
    const at = anchor ? placeCard(anchor, stop.side, size, space)
      : { x: (space.width - size.width) / 2, y: (space.height - size.height) / 2 };
    const found = { lit, x: at.x, y: at.y };
    setLayout((now) => (JSON.stringify(now) === JSON.stringify(found) ? now : found));
  }
  const latest = useRef(measure);
  latest.current = measure;
  useLayoutEffect(() => latest.current());
  // ponytail: measured every frame, a ResizeObserver per target if that ever costs something.
  useEffect(() => {
    let frame = requestAnimationFrame(function again() {
      latest.current();
      frame = requestAnimationFrame(again);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // Passive: in a narrow window the sidebar scrolls to the current page in its own effect, and this comes after.
  useEffect(() => {
    const show = () => stop.lit.forEach((selector) => document.querySelectorAll(selector)
      .forEach((node) => node.scrollIntoView({ block: "nearest", inline: "nearest" })));
    show();
    window.addEventListener("resize", show);
    return () => window.removeEventListener("resize", show);
  }, [stop, view]);

  const holes = (className: string | undefined, fill: string) => layout.lit.map((box, i) => (
    <rect key={i} className={className} {...box} rx="14" fill={fill} />
  ));

  return (
    <dialog className="tour" ref={dialog} aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}
      onCancel={(event) => { event.preventDefault(); onEnd(); }}>
      <svg className="tour__shade" width="100%" height="100%" aria-hidden="true">
        <mask id={`${id}-mask`}>
          <rect width="100%" height="100%" fill="white" />
          {holes(undefined, "black")}
        </mask>
        <rect width="100%" height="100%" fill="rgba(10,30,36,.56)" mask={`url(#${id}-mask)`} />
        <g stroke="#5fdcd2" strokeWidth="2.5">{holes("tour__ring", "none")}</g>
      </svg>
      <div className="tour__card" ref={card} style={{ left: layout.x, top: layout.y }}>
        <div className="tour__say" aria-live="polite">
          <img src="/parrot-front.svg" alt="" width="44" height="50" />
          <div>
            <h2 id={`${id}-title`}>{stop.title}</h2>
            <p id={`${id}-text`}>{stop.text(shortcut, speechReady)}</p>
          </div>
        </div>
        <div className="tour__foot">
          <span>{index + 1} of {STOPS.length}</span>
          {index > 0 && <button className="on-link" type="button" onClick={() => setIndex(index - 1)}>Back</button>}
          {!last && <button className="on-link" type="button" onClick={onEnd}>Skip tour</button>}
          <button className="on-cta" type="button" ref={next} onClick={() => (last ? onEnd() : setIndex(index + 1))}>{last ? "Done" : "Next"}</button>
        </div>
      </div>
    </dialog>
  );
}
