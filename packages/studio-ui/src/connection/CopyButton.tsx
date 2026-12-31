// Copy a command or snippet: one concern. It says "Copied" for two seconds when the browser took the text, and
// "Select and copy" when it refused (no clipboard access), so it never claims a copy that did not happen.

import { useEffect, useState, type ReactElement } from "react";
import { Icon } from "../icons/icons.js";

type Outcome = "idle" | "copied" | "refused";

export function CopyButton({ text, label, testId, look }: { readonly text: string; readonly label?: string; readonly testId?: string;
  /** The class of the buttons it stands among, in place of its own; its title is then the label. */ readonly look?: string }): ReactElement {
  const [outcome, setOutcome] = useState<Outcome>("idle");
  useEffect(() => {
    if (outcome === "idle") return;
    const timer = setTimeout(() => setOutcome("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [outcome]);
  const copy = () => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) { setOutcome("refused"); return; }
    clipboard.writeText(text).then(() => setOutcome("copied"), () => setOutcome("refused"));
  };
  const word = outcome === "copied" ? "Copied" : outcome === "refused" ? "Select and copy" : label;
  return (
    <button type="button" className={look ?? (label === undefined ? "copy-button icon-only" : "copy-button")} onClick={copy} data-testid={testId}
      data-outcome={outcome} aria-label={label === undefined ? `Copy ${text}` : undefined} title={look === undefined ? `Copy ${text.split("\n")[0]}` : label}>
      {look === undefined && <Icon name={outcome === "copied" ? "check" : "copy"} size={14} />}
      {word !== undefined && <span aria-live="polite">{word}</span>}
    </button>
  );
}
