// The one compare panel: two named ends and the field-level diff between their values. History's two picked checkpoints,
// both compare drawers and a fork against the run it came from all show this, so a comparison reads the same wherever
// it is reached from.

import { useState, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { FieldDiff } from "./FieldDiff.js";
import { changeLines, type WordsStyle } from "./change-words.js";
import "./compare.css";

export interface CompareEnd {
  /** The end in words; a saved time in it is a <time> (house style). */
  readonly label: ReactNode;
  /** Data attributes for the end's line (which run and checkpoint it is). */
  readonly attrs?: HTMLAttributes<HTMLParagraphElement> & Readonly<Record<`data-${string}`, string>>;
}

export interface ComparePanelProps {
  readonly from: CompareEnd;
  readonly to: CompareEnd;
  readonly before: unknown;
  readonly after: unknown;
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
  readonly testPrefix: string;
  readonly onSwap?: (() => void) | undefined;
  readonly label?: string;
  readonly className?: string;
  /** How the values are laid out: with it the panel says what changed in words (the field diff is one toggle away); without, it is the field diff. */
  readonly words?: WordsStyle;
  /** The raw field diff starts open (with `words`). */
  readonly rawOpen?: boolean;
  /** A step's name as the map labels it, for the words; without it a step is its id in words. */
  readonly stepName?: ((id: string) => string) | undefined;
  /** What sits between the two ends and the changes (a run comparison's steps, one line each). */
  readonly steps?: ReactNode;
  /** How many of those steps changed: with it the count says "N changes across M steps" (two runs compared). */
  readonly changedSteps?: number | undefined;
}

export function ComparePanel({ from, to, before, after, beforeLabel, afterLabel, testPrefix, onSwap, label = "State changes", className, words, rawOpen = false, stepName, steps, changedSteps }: ComparePanelProps): ReactElement {
  const [raw, setRaw] = useState(rawOpen);
  return <section className={className === undefined ? "compare-panel" : `compare-panel ${className}`} aria-label={label} data-testid={testPrefix}>
    <p className="compare-panel-end" data-testid={`${testPrefix}-from`} {...from.attrs}>From: {from.label}</p>
    <p className="compare-panel-end" data-testid={`${testPrefix}-to`} {...to.attrs}>To: {to.label}</p>
    {onSwap !== undefined && <button type="button" className="text-button compare-panel-swap" data-testid={`${testPrefix}-swap`} onClick={onSwap}>Swap saved points</button>}
    {steps}
    {words !== undefined && <ChangeWords before={before} after={after} style={words} testPrefix={testPrefix} raw={raw} setRaw={setRaw} stepName={stepName} steps={changedSteps} />}
    {(words === undefined || raw) && <FieldDiff counted={words === undefined} before={before} after={after} testPrefix={testPrefix} {...(beforeLabel === undefined ? {} : { beforeLabel })} {...(afterLabel === undefined ? {} : { afterLabel })} />}
  </section>;
}

/**
 * "3 fields changed" over three lines, each about a field of its own; "3 changes" when two of them are one field; with
 * `steps` (two runs compared, the steps that changed), "3 changes across 2 steps".
 */
export function changeCount(lines: number, fields: number, steps?: number): string {
  if (steps !== undefined) return `${lines === 1 ? "1 change" : `${lines} changes`} across ${steps === 1 ? "1 step" : `${steps} steps`}`;
  if (fields === lines) return lines === 1 ? "1 field changed" : `${lines} fields changed`;
  return lines === 1 ? "1 change" : `${lines} changes`;
}

/** What changed as one sentence per step and key; the raw field diff (paths, ids and all) opens under the toggle. */
function ChangeWords({ before, after, style, testPrefix, raw, setRaw, stepName, steps }: {
  readonly before: unknown; readonly after: unknown; readonly style: WordsStyle; readonly testPrefix: string; readonly raw: boolean; readonly setRaw: (raw: boolean) => void;
  readonly stepName: ((id: string) => string) | undefined; readonly steps: number | undefined;
}): ReactElement {
  // The count is of the lines listed under it, each change once (change-words.ts), so the chat diff and Compare say the same
  // number for the same pair; "fields" while each line is a field of its own, else "changes"; two runs compared say it
  // across the steps that changed.
  // A tool's idempotency key, a hash or a fingerprint is not counted with them: it folds under one line that opens.
  const { lines, hidden, fields, ids } = changeLines(before, after, style, stepName);
  return <div className="change-words" data-testid={`${testPrefix}-words`}>
    <p className="field-diff-summary" role="status">{lines.length === 0
      ? hidden === 0 && ids.length === 0 ? "No fields changed." : "Nothing you wrote changed; only internal details differ."
      : changeCount(lines.length, fields, steps)}</p>
    {lines.length > 0 && <ul className="change-words-list">{lines.map((line) => <li key={line.key} data-testid={`${testPrefix}-change`}>{line.text}</li>)}</ul>}
    {ids.length > 0 && <details className="change-words-ids" data-testid={`${testPrefix}-ids`}>
      <summary>internal ids changed ({ids.length})</summary>
      <ul className="change-words-list">{ids.map((line) => <li key={line.key} data-testid={`${testPrefix}-id-change`}>{line.text}</li>)}</ul>
    </details>}
    <button type="button" className="text-button field-diff-toggle" aria-expanded={raw} data-testid={`${testPrefix}-raw-toggle`}
      onClick={() => setRaw(!raw)}>{raw ? "Hide raw changes" : "Show raw changes"}</button>
  </div>;
}
