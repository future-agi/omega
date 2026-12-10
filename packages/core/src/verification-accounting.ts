import type { JsonObject, RunOutput } from "./types.js";

/** Explicit non-pass receipts; absence leaves legacy non-verifier evaluation unchanged. */
export type NonPassingRunVerificationStatus = "abstained" | "deferred" | "deferred_to_official_grader";

export function runOutputNonPassingVerification(
  output: Pick<RunOutput, "metadata"> | undefined
): NonPassingRunVerificationStatus | undefined {
  const receipt = output?.metadata?.adversarialVerification;
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  const status = receipt.status;
  return status === "abstained" || status === "deferred" || status === "deferred_to_official_grader"
    ? status : undefined;
}

/** Preserve the receipt in reduced reports; caller labels may not overwrite it. */
export function verificationAccountingMetadata(output: Pick<RunOutput, "metadata"> | undefined): JsonObject {
  const verificationStatus = runOutputNonPassingVerification(output);
  return verificationStatus === undefined ? {} : { verificationStatus };
}
