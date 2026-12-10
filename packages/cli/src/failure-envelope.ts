/**
 * A refusal or a failure as a command reports it: a stable SCREAMING_SNAKE `code`, one sentence of `cause` and one
 * sentence of `next`. The human form is the cause, then `Next: <next>`, on standard error; the `--json` form is the
 * object `{ code, cause, next }`, one line on standard output.
 */
export interface FailureEnvelope {
  readonly code: string;
  readonly cause: string;
  readonly next: string;
}

/** `<cause>` then `Next: <next>`, two lines with no newline after the second. */
export function failureEnvelopeText(envelope: FailureEnvelope): string {
  return `${envelope.cause}\nNext: ${envelope.next}`;
}

/** `{ code, cause, next }` as one line of JSON, those three fields only. */
export function failureEnvelopeJson(envelope: FailureEnvelope): string {
  return JSON.stringify({ code: envelope.code, cause: envelope.cause, next: envelope.next });
}
