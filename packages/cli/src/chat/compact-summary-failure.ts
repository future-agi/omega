/**
 * What a `/compact` the person typed reports when the model call for the summary fails: nothing was folded, and why, in
 * fixed words. The chat goes on, so a piped session keeps answering its next lines. A stop, a spent budget and a
 * directory that ends the run are not such failures; they are thrown on, as before.
 */
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { decorateTurnError } from "./auth-error-hint.js";
import { isContextWindowFullError } from "./context-window-full.js";
import { findChatHardBudgetExceededError } from "./hard-budget.js";
import { reducedDirectoryRunStop } from "./reduced-run-stop.js";

export interface CompactSummaryFailure {
  readonly failed: string;
}

export function compactSummaryFailure(
  error: unknown,
  signal: AbortSignal | undefined,
): CompactSummaryFailure {
  if (
    signal?.aborted === true ||
    (error instanceof Error && error.name === "AbortError") ||
    error instanceof OmegaSpendBudgetExceededError ||
    findChatHardBudgetExceededError(error) !== undefined ||
    reducedDirectoryRunStop(error) !== undefined
  ) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isContextWindowFullError(message)) {
    return {
      failed:
        "the chat is too long for the model to summarize in one request — /new starts a fresh chat",
    };
  }
  const known = /^Message failed: (.+?)\.?$/u.exec(
    decorateTurnError(message).split("\n", 1)[0]!,
  )?.[1];
  return {
    failed: `${known ?? "the model call for the summary failed"} — try /compact again or switch model with /model`,
  };
}
