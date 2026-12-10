// Values from a run (outputs, inputs, errors) as text, never as markup: one concern. Everything goes through
// React text nodes inside <pre>, so `<img onerror=...>` shows as those characters and a `javascript:` string
// is never a link. Values over 256 KB stay folded until asked for.

import { useState, type ReactElement } from "react";

export const LARGE_VALUE_BYTES = 256 * 1024;

/** The text a value is shown as: strings as they are, everything else as indented JSON. */
export function valueText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return String(value); }
}

export function formatBytes(bytes: number, small = "B"): string {
  if (bytes < 1024) return `${bytes} ${small}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface SafeTextProps {
  readonly value: unknown;
  readonly testId?: string;
  readonly empty?: string;
}

export function SafeText({ value, testId, empty = "Nothing here." }: SafeTextProps): ReactElement {
  const text = valueText(value);
  const bytes = new TextEncoder().encode(text).byteLength;
  const [open, setOpen] = useState(bytes <= LARGE_VALUE_BYTES);
  if (text === "") return <p className="muted" data-testid={testId}>{empty}</p>;
  if (!open) {
    return (
      <p className="muted" data-testid={testId}>
        Large value ({formatBytes(bytes)}) · <button type="button" className="link-button" onClick={() => setOpen(true)}>Load</button>
      </p>
    );
  }
  return <pre className="value" data-testid={testId}>{text}</pre>;
}
