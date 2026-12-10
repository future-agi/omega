// The field-level diff the compare panel shows: one concern. Each changed field is a row with its path and the value on
// each side, the changed values marked; the unchanged fields stay behind one toggle that says how many there are.

import { useState, type ReactElement } from "react";
import { valueText } from "../render/SafeText.js";
import { diffFields, type FieldChange } from "./field-diff.js";
import "./compare.css";

/** A value longer than this stays folded in the comparison unless it is asked for. */
export const FOLD_CHARACTERS = 2000;
/** A value longer than this, or of more lines than CLAMP_LINES, shows its first lines until Show all. */
export const CLAMP_CHARACTERS = 240;
export const CLAMP_LINES = 6;

export interface FieldDiffProps {
  readonly before: unknown;
  readonly after: unknown;
  /** The names of the two sides in the rows ("Before" and "After", "Left" and "Right"). */
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
  /** Test ids: `${testPrefix}-row`, `-before`, `-after`, `-unchanged-toggle`. */
  readonly testPrefix: string;
  /** Says how many fields changed; off under a comparison in words, which says its own count (one count per panel). */
  readonly counted?: boolean;
}

const fieldWord = (count: number) => count === 1 ? "field" : "fields";
const pathWords = (path: string) => path === "" ? "Value" : path;

export function FieldDiff({ before, after, beforeLabel = "Before", afterLabel = "After", testPrefix, counted = true }: FieldDiffProps): ReactElement {
  const [open, setOpen] = useState(false);
  const fields = diffFields(before, after);
  const changed = fields.filter((field) => field.kind !== "Unchanged");
  const unchanged = fields.filter((field) => field.kind === "Unchanged");
  return <div className="field-diff">
    {counted && <p className="field-diff-summary" role="status">{changed.length === 0 ? "No fields changed." : `${changed.length} ${fieldWord(changed.length)} changed`}</p>}
    {changed.map((field) => <ChangedRow key={field.path} field={field} beforeLabel={beforeLabel} afterLabel={afterLabel} testPrefix={testPrefix} />)}
    {unchanged.length > 0 && <>
      <button type="button" className="text-button field-diff-toggle" aria-expanded={open} data-testid={`${testPrefix}-unchanged-toggle`}
        onClick={() => setOpen(!open)}>{`${open ? "Hide" : "Show"} ${unchanged.length} unchanged ${fieldWord(unchanged.length)}`}</button>
      {open && unchanged.map((field) => <div className="field-diff-row" data-kind="unchanged" data-testid={`${testPrefix}-unchanged`} key={field.path}>
        <p className="field-diff-path"><code>{pathWords(field.path)}</code> · Unchanged</p>
        <Value label="Both" path={field.path} value={field.before} changed={false} testId={undefined} />
      </div>)}
    </>}
  </div>;
}

function ChangedRow({ field, beforeLabel, afterLabel, testPrefix }: {
  readonly field: FieldChange; readonly beforeLabel: string; readonly afterLabel: string; readonly testPrefix: string;
}): ReactElement {
  return <div className="field-diff-row" data-kind={field.kind.toLowerCase()} data-testid={`${testPrefix}-row`}>
    <p className="field-diff-path"><code>{pathWords(field.path)}</code> · {field.kind}</p>
    <div className="field-diff-values">
      <Value label={beforeLabel} path={field.path} value={field.before} changed testId={`${testPrefix}-before`} />
      <Value label={afterLabel} path={field.path} value={field.after} changed testId={`${testPrefix}-after`} />
    </div>
  </div>;
}

function Value({ label, path, value, changed, testId }: {
  readonly label: string; readonly path: string; readonly value: unknown; readonly changed: boolean; readonly testId: string | undefined;
}): ReactElement {
  const text = value === undefined ? "" : value === "" ? '""' : valueText(value);
  const [shown, setShown] = useState(false), [all, setAll] = useState(false);
  // The whole value stays in the page (to copy and search); only its height is held to its first lines.
  const long = text.length > CLAMP_CHARACTERS || text.split("\n").length > CLAMP_LINES;
  return <div role="group" aria-label={`${label} ${pathWords(path)}`}>
    <p className="diff-value-label">{label}</p>
    {value === undefined ? <p className="muted" data-testid={testId}>Not present</p>
      : text.length > FOLD_CHARACTERS && !shown
        ? <p className="muted">Large value ({text.length} characters) · <button type="button" className="link-button field-diff-fold" data-testid="compare-value-toggle"
            aria-label={`Show ${label.toLowerCase()} ${pathWords(path)}`} onClick={() => setShown(true)}>Show</button></p>
        : <><pre className="value field-diff-value" data-changed={changed} data-folded={long && !all ? "true" : undefined} data-testid={testId}>{text}</pre>
          {long && <button type="button" className="text-button field-diff-more" aria-expanded={all} aria-label={`${all ? "Show less of" : "Show all of"} ${label.toLowerCase()} ${pathWords(path)}`}
            onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}</>}
  </div>;
}
