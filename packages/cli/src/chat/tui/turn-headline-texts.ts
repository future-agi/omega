/** The fixed first lines of a failed turn's card, without the code that builds the card. */
export const UNKNOWN_MODEL_TURN_HEADLINE = "Message failed: that model isn't available.";
export const SANDBOX_TURN_HEADLINE = "Message failed: the sandbox blocked this action.";

// This template interpolates only the producer's digit-only repair count, never a provider detail.
export const VERIFICATION_EXHAUSTED_HEADLINE_RE = Object.freeze(
  /^Message stopped: an independent check rejected the final answer after (\d+) repair attempts?\.$/u,
);
export type VerificationExhaustedHeadline =
  `Message stopped: an independent check rejected the final answer after ${number} repair ${"attempt" | "attempts"}.`;
export function verificationExhaustedHeadline(retries: string): VerificationExhaustedHeadline {
  return `Message stopped: an independent check rejected the final answer after ${retries} repair ${retries === "1" ? "attempt" : "attempts"}.` as VerificationExhaustedHeadline;
}

export const HOST_REJECTED_ANSWER_HEADLINE =
  "Message failed: omega did not accept the draft answer, so it was withheld.";

/** the headline of the same withheld exact answer when the operator chose deny on this turn's script card. */
export const SCRIPT_DECLINED_ANSWER_HEADLINE =
  "Message stopped: you declined the script, so it did not run and no computed answer was given.";

/** The first line of the card when `--max-budget-usd` stops a message. */
export const SPEND_CAP_TURN_HEADLINES = Object.freeze({
  "used-up": "Message stopped: this chat has reached its spend cap.",
  "route-unpriced": "Message stopped: the spend cap cannot price this model.",
  "cost-unknown": "Message stopped: the spend cap cannot count what this model costs.",
} as const);
