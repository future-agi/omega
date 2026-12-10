// A saved state value in a checkpoint's Details: each key above its value, nested values indented under their key,
// words for plain values, indented JSON past MAX_DEPTH; long text and long JSON are clamped with Show all, wrap in
// place and offer Copy of the whole value. The raw JSON stays behind the Details' Raw control.

import { Fragment, useState, type ReactElement } from "react";
import { clampLines, clampText, readableValue } from "./history-value.js";
import "./history-value.css";

export function HistoryValue({ value, label, depth = 0 }: { readonly value: unknown; readonly label: string; readonly depth?: number }): ReactElement {
  const readable = readableValue(value, depth);
  if (readable.kind === "text") return <Clamped text={readable.text} quiet={readable.quiet} label={label} />;
  if (readable.kind === "json") return <Clamped text={readable.text} json label={label} />;
  return <dl className="history-value-fields" data-testid="history-value-fields">
    {readable.fields.map((field, index) => <Fragment key={`${index}:${field.label}`}>
      <dt>{field.label}</dt>
      <dd><HistoryValue value={field.value} label={/^Item \d+$/.test(field.label) ? `${field.label.toLowerCase()} in ${label}` : `${field.label} of ${label}`} depth={depth + 1} /></dd>
    </Fragment>)}
  </dl>;
}

/** Text clamped by characters, or indented JSON clamped by lines; both wrap in place, so the column does not scroll sideways. */
function Clamped({ text, quiet = false, json = false, label }: { readonly text: string; readonly quiet?: boolean; readonly json?: boolean; readonly label: string }): ReactElement {
  const [open, setOpen] = useState(false), [copied, setCopied] = useState(false);
  const { head, clamped } = json ? clampLines(text) : clampText(text);
  const shown = open || !clamped ? text : head;
  const more = clamped && <button type="button" className="text-button history-value-more" data-testid="history-value-more" aria-expanded={open}
    aria-label={`${open ? "Show less of" : "Show all of"} the ${label}`} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button>;
  // Text of 60 characters or more, and all JSON, offers Copy of the whole value, folded or not.
  const copy = (json || text.length > 59) && <button type="button" className="text-button history-value-more" data-testid="history-value-copy" aria-label={`Copy the ${label}`}
    onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined)}>{copied ? "Copied" : "Copy"}</button>;
  if (json) return <div className="history-value-block"><pre className="history-value-json" data-testid="history-value" role="group" aria-label={`The ${label} as JSON`}>{shown}</pre>{more}{copy && <> {copy}</>}</div>;
  return <span className={quiet ? "history-value-text muted" : "history-value-text"} data-testid="history-value">
    {shown}{more && <> {more}</>}{copy && <> {copy}</>}
  </span>;
}
