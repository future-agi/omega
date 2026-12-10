import { safeTuiDetailText } from "./error-safety.js";

/** Preserve a controller's reason, redacted and single-line; use recovery copy only when absent. */
export function signInFailureText(reason: string | undefined, fallback: string): string {
  if (reason === undefined || reason.trim().length === 0) return fallback;
  const text = safeTuiDetailText(reason);
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}
