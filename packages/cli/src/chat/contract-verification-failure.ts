/**
 * What a one-shot chat says on stderr when deep verification (`--verify-tree deep`, `--contract-verifier on`) still fails
 * after its repair rounds. The answer stands. The counterexamples are the checking model's words, so they are cleaned.
 */
import type { RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { isRecord } from "./tui/red-green-shell.js";

const MAX_CHARS = 400;

/** The failure as one line, or `undefined` when the last check passed, gave no judgement or did not run. */
export function contractVerificationFailure(run: Pick<RunOutput, "metadata">): string | undefined {
  const report = ownField(run.metadata, "contractVerification");
  if (!isRecord(report) || ownField(report, "verdict") !== "failed") return undefined;
  const listed = ownField(report, "counterexamples");
  const [first, ...others] = (Array.isArray(listed) ? listed : []).filter(
    (item): item is string => typeof item === "string",
  );
  const found =
    first === undefined
      ? "."
      : `: ${safeTuiDetailText(first, MAX_CHARS)}${others.length > 0 ? ` (and ${others.length} more)` : ""}`;
  const later =
    ownField(report, "workedSinceCheck") === true
      ? " The model kept working after this check, and the result was not checked again."
      : "";
  return `omega chat: deep verification failed, the work does not meet the request${found}${later}\n`;
}
