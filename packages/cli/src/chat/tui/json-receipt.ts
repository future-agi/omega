/**
 * Recognising a `--json` receipt in the transcript.
 *
 * A `--json` receipt is a machine contract the operator is meant to COPY. Wrapping it to the
 * terminal width inserts real newlines into keys and values (`"resear\n  cher"`), so what is on
 * screen is no longer the document the command produced. The renderer therefore emits a JSON
 * receipt as LOGICAL lines and lets the terminal soft-wrap them, which is the wrap a copy rejoins.
 *
 * Both predicates are shape-gated before `JSON.parse`, so ordinary prose never pays for the parse.
 * They are deliberately about the TEXT, not about which command produced it: any surface that
 * prints JSON gets the same treatment, and no surface has to declare itself.
 */

/** Cheap shape gate: a JSON document opens and closes with matching structural brackets. */
function looksLikeJsonDocument(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  return (first === "{" && last === "}") || (first === "[" && last === "]");
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the WHOLE receipt is one JSON document — the `--json` flag's own output, whether it
 * arrived as a single line or pretty-printed across several.
 */
export function isJsonReceipt(text: string): boolean {
  return looksLikeJsonDocument(text) && parses(text.trim());
}

/**
 * True when THIS line is a complete JSON document on its own. Covers the receipts that print a human
 * summary and then the machine payload on a final line (`/profiles export`), where the message as a
 * whole is not JSON but one line of it is.
 */
export function isJsonReceiptLine(line: string): boolean {
  return isJsonReceipt(line);
}
