// The composer's place while this agent cannot run here (STUDIO-10X §6.9 "Code no longer loads", calm rule 5): one
// concern. The composer is absent (nothing that cannot work is shown), and this says why in its place, so the
// conversation never just loses its composer. When the agent's code does not load, it is the cause card: the file, the
// error by line, the server's fix, and what comes back; it is read again whenever omega dev loads code, so a save
// updates it, and a fix brings the composer (and a failed turn's Retry) back. There is no Open in editor until the
// worker maps errors to source on this machine (§6.9: absent, not faked), so the card has no button: saving the file is
// the action, and the card says so.

import type { ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { loadProblemWords, type EntryLoadError, type LoadProblemAction } from "./load-problem.js";
import "./failure.css";

export interface CannotRunBarProps {
  /** The agent's load error and the module it comes from, when its code does not load. */
  readonly load: { readonly error: EntryLoadError; readonly module: string } | undefined;
  /** Why it cannot run otherwise, with the fix, when the page knows. */
  readonly reason: string | undefined;
  /** The conversation has turns (its code loaded before). */
  readonly hadTurns: boolean;
  /** A failed turn's Retry this step comes back with the code. */
  readonly canRetry: boolean;
  /** The screen's own action that comes back with the code: Send (the composer's, by default) or Run (a run bar's). */
  readonly action?: LoadProblemAction | undefined;
}

export function CannotRunBar({ load, reason, hadTurns, canRetry, action }: CannotRunBarProps): ReactElement {
  if (load === undefined) {
    return (
      <div className="composer composer-bar" data-testid="cannot-run" data-cause="not-runnable">
        <p className="composer-bar-line quiet">{reason ?? "This agent can't run here, so there is nothing to send it."}</p>
      </div>
    );
  }
  const words = loadProblemWords(load.error, load.module, { hadTurns, canRetry, action });
  return (
    <section className="composer composer-bar code-not-loading" data-testid="cannot-run" data-cause="code" role="status" aria-label={words.headline}>
      <p className="code-not-loading-head"><Icon name="cross" size={16} /><strong data-testid="code-not-loading-head">{words.headline}</strong></p>
      <p className="code-not-loading-detail" data-testid="code-not-loading-detail">{words.detail}</p>
      {words.hint !== undefined && <p className="code-not-loading-note">{words.hint}</p>}
      <p className="code-not-loading-note quiet" data-testid="code-not-loading-next">{words.next}</p>
    </section>
  );
}
