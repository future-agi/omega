/**
 * Internal: derives `RunOutput.verificationVerdict` from a run's final adversarial-verification
 * receipt. Not re-exported from the package index; the public surface is the
 * {@link RunVerificationVerdict} type on `RunOutput`.
 */

import type { OmegaAdversarialVerificationReceipt } from "./adversarial-verify.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, RunVerificationVerdict } from "./types.js";

// A total map: a receipt status added to the union must force a verdict decision here.
const RECEIPT_VERDICTS: Record<OmegaAdversarialVerificationReceipt["status"], RunVerificationVerdict> = {
  verified: "verified",
  refuted: "refuted",
  abstained: "unverified",
  declined: "unverified",
  deferred_to_official_grader: "unverified"
};

/**
 * `RunOutput.verificationVerdict` for a run whose adversarial verifier was active, read from the run's
 * final receipt (the JSON form in `metadata.adversarialVerification`), so the verdict and the receipt
 * can never disagree. No receipt (a model-call limit, a handoff, or a run that ended before any check)
 * is `unverified`.
 */
export function runVerificationVerdict(receipt: JsonObject | undefined): RunVerificationVerdict {
  const status = receipt === undefined ? undefined : ownField(receipt, "status");
  return typeof status === "string" && Object.hasOwn(RECEIPT_VERDICTS, status)
    ? RECEIPT_VERDICTS[status as OmegaAdversarialVerificationReceipt["status"]]
    : "unverified";
}
