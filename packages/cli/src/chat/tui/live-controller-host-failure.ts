/**
 * The failure card for a turn that failed on a sentence this product itself wrote.
 *
 * `formatTuiTurnFailure` withholds the detail of an unclassified failure (auth-error-hint.ts: a provider, tool or OS
 * message can carry a multi-word secret that no redaction reliably delimits), so the operator reads only "Details
 * withheld". A few failures are not that: the controller throws a FIXED sentence of its own (a benchmark route that
 * changed after its first provider dispatch), or the session store layer does (a final workflow receipt that could not
 * be made durable). Such a sentence carries nothing a provider, a tool or the OS controls, and withholding it leaves
 * the operator unable to tell a durability or route failure from a model failure.
 *
 * The match is EXACT and CLOSED: a plain `Error` whose whole message equals one of the sentences below. A longer
 * message that merely contains one (a `: <detail>` suffix, an echoed provider body), a subclass, a non-Error throw and
 * the error's `cause` are never shown; they keep the withheld card. No wording is authored here: the card is the thrown
 * sentence and the stable turn code.
 */

/** Thrown by the controller's benchmark route witness when the route differs from its first dispatch. */
export const BENCHMARK_ROUTE_CHANGED_FAILURE = "Benchmark runtime route changed after its first provider dispatch.";

/** Thrown by `persistWorkflowReceipt` (session-controls.ts) when a fail-closed receipt write is rejected. */
export const FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE = "Final workflow receipt could not be persisted.";

const HOST_ORIGINATED_TURN_FAILURES: ReadonlySet<string> = new Set([
  BENCHMARK_ROUTE_CHANGED_FAILURE,
  FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE,
]);

/** The stable turn-failure code the other failure cards carry (turn-error-copy.ts, turn-failure-disposition.ts). */
const TUI_TURN_CODE = "TUI-TURN-001";

/**
 * The card for a closed-set host sentence, or `undefined` for every other failure (which keeps
 * `formatTuiTurnFailure`'s withheld-detail card).
 */
export function hostOriginatedTurnFailureCard(error: unknown): string | undefined {
  try {
    // A subclass can inherit name === "Error". Keep the documented plain-Error boundary,
    // and fail closed if a proxy or accessor refuses inspection.
    if (!(error instanceof Error) || Object.getPrototypeOf(error) !== Error.prototype || error.name !== "Error") {
      return undefined;
    }
    // Read once: an accessor may change between the closed-set check and rendering.
    const message = error.message;
    if (typeof message !== "string" || !HOST_ORIGINATED_TURN_FAILURES.has(message)) return undefined;
    return `${message}\n[${TUI_TURN_CODE}]`;
  } catch {
    return undefined;
  }
}
