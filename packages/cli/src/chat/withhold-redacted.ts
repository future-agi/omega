import { regExpMatch } from "../own-fields.js";
import { redactSensitiveText } from "./local-diagnostics.js";

/**
 * At export/display sinks, withhold the whole field if credential rules added a marker:
 * the shared redactor may have removed only the first word of a multiword credential.
 * Existing markers alone do not trigger withholding; home-path-only rewrites stay intact.
 */
export function withholdRedactedText(text: string): string {
  const redacted = redactSensitiveText(text);
  return redactionMarkerCount(redacted) > redactionMarkerCount(text) ? "[redacted]" : redacted;
}

function redactionMarkerCount(text: string): number {
  return regExpMatch(text, /\[redacted/g)?.length ?? 0;
}
