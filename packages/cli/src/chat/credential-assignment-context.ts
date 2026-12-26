import { regExpTest } from "../own-fields.js";
/**
 * IS THIS AN ASSIGNMENT, OR IS IT ENGLISH?
 *
 * `credential-value.ts` answers "does this VALUE look like key material". That is the right question
 * once you know you are looking at an assignment. It is the wrong question when you are not — and the
 * free-text scrubber could not tell, so it read a sentence as one:
 *
 *     Check saved credentials: run `omega auth status` in a terminal.
 *
 * `credentials` matched the credential-key pattern, `: ` matched the separator, and `run` became the
 * value — so `/logout`, the surface whose whole point is to explain that a local backend holds no
 * account, printed `Check saved credentials=[redacted] \`omega auth status\` in a terminal.` and ate
 * a word of its own instruction. Same class as OMEGA-QA-040, one surface further on.
 *
 * The distinction is in the SEPARATOR and its surroundings, not in the value:
 *
 *  - `=` is never English punctuation. `password=hunter2` is an assignment wherever it appears, so
 *    the equals form is never treated as prose.
 *  - `:` is sentence punctuation as well as a field separator, so it needs corroboration. A quoted
 *    value (`credential: "opaque-value"`) is a field. An unquoted value is a field UNLESS the key is
 *    the tail of an English phrase AND the sentence carries on past the value — both, not either.
 *
 * Requiring both is what keeps this from being a loosening. `credentials: opaque-value` at the end of
 * a field still redacts, because nothing follows it; `my token: abc123opaque` still redacts, for the
 * same reason. Only a credential word sitting mid-sentence with the sentence continuing after it is
 * read as prose — and even then the caller still redacts when the value is positively secret-shaped.
 */

/** `\?"?  :` — the colon form, allowing the quote and escape a JSON-stringified field carries. */
const COLON_SEPARATOR_RE = /^\\?["']?[^\S\r\n]*:/u;

/** A quoted value is a field, not a sentence: `credential: "opaque-value"`, `"token": '…'`. */
const QUOTED_VALUE_RE = /^\\?["']?[^\S\r\n]*:[^\S\r\n]*\\?["']/u;

/**
 * The key is the tail of an English phrase when a lowercase word runs straight into it
 * (`Check saved ` + `credentials`). A key at the start of a line, or after `{`, `,`, `"` or a dash,
 * is a field name. The last two characters say it: the whole text before the key is long, and a text can hold many keys.
 */
const PHRASE_TAIL_RE = /^[a-z][^\S\r\n]$/u;

/**
 * The sentence carries on: whitespace, then something that is not the punctuation a structured field
 * ends with. `run \`omega auth status\` in a terminal.` continues; `opaque-value` at a line end,
 * or followed by `,` / `}` / `]`, does not.
 */
const SENTENCE_CONTINUES_RE = /^[^\S\r\n]+[^\s,;}\]]/u;

/**
 * True when a `key<separator>value` hit is English prose rather than an assignment, so redacting its
 * "value" would destroy a word the operator is meant to read.
 *
 * @param before  everything on the line before the key.
 * @param separatorAndValue  the separator and the value, exactly as the rule matched them.
 * @param after  everything after the match, on the same line.
 */
export function credentialAssignmentIsProse(input: {
  readonly before: string;
  readonly separatorAndValue: string;
  readonly after: string;
}): boolean {
  if (!regExpTest(COLON_SEPARATOR_RE, input.separatorAndValue)) return false;
  if (regExpTest(QUOTED_VALUE_RE, input.separatorAndValue)) return false;
  return regExpTest(PHRASE_TAIL_RE, input.before.slice(-2)) && regExpTest(SENTENCE_CONTINUES_RE, input.after);
}
