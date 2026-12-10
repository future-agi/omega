/** A provider-marked refusal, thrown only when a run opts into `onModelRefusal: "error"`.
 * Answer content is intentionally omitted: refusals can quote sensitive prompt data.
 */
export class OmegaModelRefusalError extends Error {
  /** Stable discriminator for callers that cannot use instanceof across package boundaries. */
  readonly code = "OMEGA_MODEL_REFUSAL";

  constructor(
    /** Registered provider id that returned the refused response. */
    readonly provider: string,
    /** Model selection used for the refused turn. */
    readonly model: string,
    /** The provider's own refusal/finish code, never inferred from answer prose. */
    readonly reason: string
  ) {
    super(`Model ${model} from provider ${provider} refused the response (${reason}).`);
    this.name = "OmegaModelRefusalError";
  }
}

// Preserve the ordinary provider error in answer mode without attaching response content.
const refusalFailures = new WeakMap<Error, string>();

/** @internal Records only a provider-native refusal code, never diagnostic prose. */
export function markModelRefusalFailure(error: Error, reason: string): void {
  refusalFailures.set(error, reason);
}

/** @internal Recovers the structured refusal when collection throws instead of returning a response. */
export function modelRefusalFailureReason(error: unknown): string | undefined {
  return error instanceof Error ? refusalFailures.get(error) : undefined;
}
