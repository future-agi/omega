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

/** Structured provider error codes that signify a terminal safety/policy refusal. */
const SAFETY_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "cyber_policy",
  "content_policy_violation",
  "content_filter",
  "safety_policy",
  "policy_violation",
  "refusal"
]);

/** Structured gateway refusal error-message patterns (never matched on ordinary model prose). */
const GATEWAY_REFUSAL_ERROR_PATTERNS: readonly (readonly [RegExp, (m: RegExpExecArray) => string])[] = [
  [/\bclaude refusal \(([^)\s]{1,48})\)/iu, (m) => `refusal_${m[1]!.toLowerCase()}`],
  [/\bResponses stream error:\s*\d+\s+(cyber_policy|content_policy_violation|content_filter|safety_policy|policy_violation|refusal)\b/iu, (m) => m[1]!.toLowerCase()],
  [/"code"\s*:\s*"(cyber_policy|content_policy_violation|content_filter|safety_policy|policy_violation|refusal)"/iu, (m) => m[1]!.toLowerCase()]
];

/**
 * Detect a terminal provider safety/policy refusal from structured error fields or a gateway's
 * own error envelope. Returns a normalized reason code, or `undefined` for ordinary failures.
 */
export function detectProviderSafetyRefusalReason(error: unknown): string | undefined {
  // Do not invoke accessors on errors thrown by provider code.
  const data = (value: object, key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof OmegaModelRefusalError) return current.reason;
    if (current instanceof Error) {
      const marked = refusalFailures.get(current);
      if (marked !== undefined) return marked;
      const providerCode = data(current, "providerCode");
      if (typeof providerCode === "string" && SAFETY_REFUSAL_CODES.has(providerCode.trim().toLowerCase())) {
        return providerCode.trim().toLowerCase();
      }
      const message = data(current, "message");
      if (typeof message === "string") for (const [pattern, extract] of GATEWAY_REFUSAL_ERROR_PATTERNS) {
        const match = pattern.exec(message);
        if (match !== null) return extract(match);
      }
      current = data(current, "cause");
      continue;
    }
    break;
  }
  return undefined;
}

/** True when `error` represents a terminal provider safety/policy refusal (never retryable). */
export function isModelRefusalError(error: unknown): boolean {
  return detectProviderSafetyRefusalReason(error) !== undefined;
}

/** @internal Recovers the structured refusal when collection throws instead of returning a response. */
export function modelRefusalFailureReason(error: unknown): string | undefined {
  return detectProviderSafetyRefusalReason(error);
}
