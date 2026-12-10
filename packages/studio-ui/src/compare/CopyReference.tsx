// A run's or a checkpoint's id, copied rather than shown (house style: no raw ids as content), and a saved time as a
// <time> in house style with the exact time as its title. Both compare dialogs use these.

import { useState, type ReactElement } from "react";
import { exactTime } from "../threads/history-words.js";
import { savedWords } from "./run-labels.js";

export function CopyReference({ testId, text, label }: { readonly testId: string; readonly text: string; readonly label: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined); };
  return <button type="button" className="text-button compare-copy" data-testid={testId} aria-label={copied ? `Copied: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label}
    onClick={copy}>{copied ? "Copied" : "Copy reference"}</button>;
}

/** When a checkpoint was saved: "11:04 AM" today, "Nov 20, 10:00 AM" otherwise, the exact time on hover. */
export function SavedTime({ iso }: { readonly iso: string }): ReactElement {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? <time dateTime={iso} title={exactTime(ms)}>{savedWords(iso)}</time> : <>an unknown time</>;
}
