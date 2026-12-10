import { advanceConsoleValueWait, type ConsoleValueWait } from "./page-logs.js";

/** The longest console text one evidence record keeps. */
const EVIDENCE_CONSOLE_MAX_CHARS = 512;

function truncateEvidence(value: string): string {
  return value.length <= EVIDENCE_CONSOLE_MAX_CHARS ? value : `${value.slice(0, EVIDENCE_CONSOLE_MAX_CHARS)}\n[omega truncated ${value.length - EVIDENCE_CONSOLE_MAX_CHARS} chars]`;
}

/** The text of one console record of the native evidence, after the console redactor has read it. */
export function nativeEvidenceDiagnosticText(value: string, scrub: (text: string) => string = (text) => text): string {
  // Remembered secret values are replaced first, whole, so the key-based redaction below (which takes a quoted value
  // through its closing quote but an unquoted one only up to a space) leaves no tail of one. They are replaced again once
  // the text's whitespace is normalised, before the cut.
  const normalized = scrub(value);
  const redacted = normalized
    .replace(/\b(bearer)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(/\b(password|passwd|secret|token|authorization|api[_-]?key|access[_-]?key|cookie)\b\s*([:=])\s*(?:"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|[^\s,;'"])+/giu, "$1$2[REDACTED]")
    .replace(/(["'](?:password|passwd|secret|token|authorization|api[_-]?key|access[_-]?key|cookie)["']\s*:\s*["'])[^"']*/giu, "$1[REDACTED]");
  return truncateEvidence(scrub(scrub(redacted).replace(/\s+/gu, " ").trim()));
}

/**
 * The text one console record has in the native evidence. The remembered secret values are replaced first, whole, on the text as the page logged it:
 * the console redactor cuts a record at 512 characters, rewrites URLs and collapses blanks, so a value that straddles the cut or holds a run of blanks or a URL
 * would not match afterwards and a head of it would stay. The redactor reads the record next, and the values are replaced again on what it leaves.
 * The record that follows one that ends where a value is still to come (`password:`, `Authorization: Bearer`) is `[REDACTED]` when it has the same level and comes
 * within the window of the console tools, because `wait` is the same per-level wait state they keep: a record clears only the wait of its own level, so a record of another level
 * does not end it. A record that falls in the window is not read for its text.
 */
export function nativeEvidenceConsoleText(wait: ConsoleValueWait, type: string, text: string, now: number, scrub: (text: string) => string): string {
  const { record, withheld } = advanceConsoleValueWait(wait, type, text, now, scrub);
  return withheld ? "[REDACTED]" : nativeEvidenceDiagnosticText(record.text, scrub);
}
