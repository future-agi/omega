// A value shown in the story (the Steps level, a failure's "what it was given"): one concern. Wrapped, never cut with
// "…" (calm rule 15): past its preview (twelve lines as laid out, a long line wrapping into several; the Steps level's
// result preview is three, §6.4) it folds behind "Show all", which shows every character. Text only, never markup.

import { useLayoutEffect, useRef, useState, type ReactElement } from "react";

/** The lines a folded value shows (calm rule 15). */
export const PREVIEW_LINES = 12;

export function ValueBlock({ label, text, more, lines = PREVIEW_LINES }: {
  readonly label: string; readonly text: string; readonly more?: string | undefined; readonly lines?: number;
}): ReactElement {
  const whole = more === undefined || more === "" ? text : `${text}\n→ ${more}`;
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  // Whether it is longer than the fold is measured as laid out (a long line wraps), never guessed from its characters.
  useLayoutEffect(() => {
    const pre = box.current;
    if (pre === null || all) return;
    const measure = () => setLong(pre.scrollHeight > pre.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(pre);
    return () => observer?.disconnect();
  }, [whole, all, lines]);
  return (
    <div className="value-block" data-testid="value-block">
      <span className="value-label">{label}</span>
      <pre ref={box} className="value-text" data-folded={!all} style={{ ["--value-lines" as string]: lines }}>{whole}</pre>
      {(long || all) && (
        <button type="button" className="text-button" onClick={() => setAll(!all)} aria-expanded={all}>{all ? "Show less" : "Show all"}</button>
      )}
    </div>
  );
}
