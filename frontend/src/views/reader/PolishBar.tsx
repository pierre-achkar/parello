interface Props {
  busy: boolean;
  /** The local model doing the work, when known. */
  model?: string;
  changed: number;
  original: boolean;
  onToggle: () => void;
  onUndo: () => void;
}

export function PolishBar({ busy, model, changed, original, onToggle, onUndo }: Props) {
  if (busy) {
    return (
      <div className="polish-bar is-busy" role="status">
        <span className="spin" />
        <span>Polishing{model && ` with ${model}`}. This fixes grammar and removes filler and repeated words. The original stays readable.</span>
      </div>
    );
  }
  return (
    <div className="polish-bar" role="status">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3 1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6L12 3z" /><path d="M19 16v4M17 18h4" /></svg>
      <span>
        <b>Polished.</b>{" "}
        {changed === 0 ? "No lines changed."
          : changed === 1 ? "1 line changed, it’s marked in the text."
          : `${changed} lines changed, they’re marked in the text.`}
      </span>
      <button className="fb-btn" type="button" onClick={onToggle}>{original ? "Show polished" : "Show original"}</button>
      <button className="fb-btn" type="button" onClick={onUndo}>Undo</button>
    </div>
  );
}
