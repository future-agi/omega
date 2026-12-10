// The step view's Try this call (StepView.tsx). Trying a call is the operator's ("calls:try", caller-may.ts): a caller whose list
// leaves it out finds it off, with the operator's reason under it in the refused-note look, and a click opens nothing. A refusal
// still met when the call's starting point was read (a 403) is said under it in the same look, the step view kept as it was.

import type { ReactElement } from "react";
import { RefusedNote } from "../connection/RefusedNote.js";

export function TryCallButton({ onTry, refused, refusal }: {
  readonly onTry: () => void;
  /** Why this caller may not try a call (null: it may). */
  readonly refused: string | null;
  /** A refusal still met on the last try, in the role's words. */
  readonly refusal?: string | undefined;
}): ReactElement {
  const reason = refused ?? refusal ?? null;
  return (
    <span className="refused-control">
      <button type="button" className="link-button" onClick={() => { if (refused === null) onTry(); }} data-testid="step-view-try-call"
        disabled={refused !== null} data-refused={refused === null ? undefined : true} aria-describedby={reason === null ? undefined : "step-view-try-why"}
        title={refused ?? "Send this step's last model call again with another prompt, model or settings (p). Nothing else runs."}>
        Try this call
      </button>
      <RefusedNote reason={reason} id="step-view-try-why" className="refused-line" />
    </span>
  );
}
