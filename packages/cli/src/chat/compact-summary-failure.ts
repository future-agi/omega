/**
 * What a `/compact` the person typed reports when the model call for the summary fails: nothing was folded, and why, in
 * fixed words. The chat goes on, so a piped session keeps answering its next lines. A stop, a spent budget, a refused
 * held secret and a directory that ends the run are not such failures; they are thrown on, as before.
 */
import {
  LocalOnlyError,
  OmegaFinalResponseRequiredError,
  OmegaSpendBudgetExceededError,
} from "@omega/core";
import { isHeldSecretAdmissionRefused } from "../connect/known-secret-values.js";
import { decorateTurnError } from "./auth-error-hint.js";
import { COMPACT_CHAT_TOO_LONG, isContextWindowFullError } from "./context-window-full.js";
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
    reducedDirectoryRunStop(error) !== undefined ||
    isHeldSecretAdmissionRefused()
  ) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof LocalOnlyError) return { failed: message }; // trying again would not help
  if (isContextWindowFullError(message)) return { failed: COMPACT_CHAT_TOO_LONG };
  const [headline, second] = decorateTurnError(message).split("\n", 2);
  const known = /^Message failed: (.+?)\.?$/u.exec(headline!)?.[1];
  // A refused sign-in or a used-up account keeps the advice the chat gives for a message: it is what helps there.
  const signIn = /^Fix: (.*\/login\b.*?)\.?$/u.exec(second ?? "")?.[1];
  const advice =
    signIn?.replace("then resend", "then type /compact again") ??
    "try /compact again or switch model with /model";
  const cutOff =
    error instanceof OmegaFinalResponseRequiredError && error.reason === "output_truncated"
      ? "the summary was cut off at the model's output limit"
      : undefined;
  return { failed: `${cutOff ?? known ?? "the model call for the summary failed"} — ${advice}` };
}
