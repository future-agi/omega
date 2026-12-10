import { refusal, type RefusalEnvelope, type RefusalInit } from "@omega/core";
import { sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "./chat/terminal-text-sanitizer.js";
import { regExpReplace } from "./own-fields.js";

/** Where {@link printRefusal} writes: one call per line, without the trailing newline. */
export interface RefusalOutput {
  /** `--json`: the envelope goes to stdout as `{ "refusal": … }`; otherwise two lines go to stderr. */
  readonly json: boolean;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  /** A command's own masking (a deploy prints known credentials masked), applied to cause, next and docs before printing. */
  readonly mask?: (text: string) => string;
}

/**
 * The envelope a CLI refusal prints: built with core's `refusal()` (cause and next scrubbed of secret values and the home
 * directory), then with terminal control sequences (ESC, CSI, OSC) and unsafe control characters stripped from its text.
 */
export function cliRefusal(init: RefusalInit, mask?: (text: string) => string): RefusalEnvelope {
  const envelope = refusal(init).refusal;
  const clean = (text: string): string => oneLine(sanitizeExternalTerminalText(mask === undefined ? text : mask(text)));
  return Object.freeze({
    kind: envelope.kind,
    code: envelope.code,
    cause: clean(envelope.cause),
    next: clean(envelope.next),
    ...(envelope.docs === undefined ? {} : { docs: clean(envelope.docs) }),
    ...(envelope.retryable === undefined ? {} : { retryable: envelope.retryable })
  });
}

/**
 * Prints a refusal: `<cause>` then `Next: <next>` on stderr, or `{ "refusal": RefusalEnvelope }` on stdout under `--json`.
 * The exit code stays the command's documented one (1 = refused or failed); the JSON tells a refusal apart.
 */
export function printRefusal(envelope: RefusalEnvelope, output: RefusalOutput): void {
  const clean = (text: string): string => oneLine(sanitizeExternalTerminalText(output.mask === undefined ? text : output.mask(text)));
  const shown: RefusalEnvelope = {
    kind: envelope.kind,
    code: clean(envelope.code),
    cause: clean(envelope.cause),
    next: clean(envelope.next),
    ...(envelope.docs === undefined ? {} : { docs: clean(envelope.docs) }),
    ...(envelope.retryable === undefined ? {} : { retryable: envelope.retryable })
  };
  if (output.json) {
    output.stdout(stringifyTerminalSafeJson({ refusal: shown }));
    return;
  }
  output.stderr(shown.cause);
  output.stderr(`Next: ${shown.next}`);
}

/** Cause and next are one line each: a newline or tab inside them becomes a space. */
function oneLine(text: string): string {
  return regExpReplace(text, /[\n\t]+/g, " ").trim();
}
