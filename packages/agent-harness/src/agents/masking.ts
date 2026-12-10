import { redactFindings, scanSecretsAndPii } from "@omega/core";

/**
 * Context persistence/preview screen v1. Scan before any clipping, not after a credential has been
 * split at the excerpt boundary. Reuses the memory-write detectors; opaque Bearer/Basic credentials
 * also need their HTTP scheme, since a random token need not match any vendor-key detector.
 * A clean screen is not a trust decision. Unknown secret formats can still require host policy.
 */
export function redactContextText(text: string): string {
  try {
    const headers = text.replace(/\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+\/-]+=*/gi, "[redacted:authorization]");
    return redactFindings(headers, scanSecretsAndPii(headers)).replace(/\[REDACTED:/g, "[redacted:");
  } catch {
    // A broken detector must not turn a preview or persisted summary into a raw-content fallback.
    return "[redacted:screen-error]";
  }
}
