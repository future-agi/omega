/**
 * A run that ended because the model's output limit cut three replies in a row in the middle of a tool call (the core's
 * `OMEGA_OUTPUT_LIMIT_REPEATED`). Each of them was paid for, and a fourth would be cut at the same place.
 */
export function isRepliesCutError(message: string): boolean {
  return /\breply reached its output limit \d+ times in a row\b/u.test(message);
}

export const REPLIES_CUT_CAUSE = "three replies in a row were cut off before they were complete";
const SMALLER =
  "Nothing in them was done; what was done before them is kept. Ask for it in smaller parts, such as one section of a file at a time.";
// A chat asks for up to 65,536 tokens a reply and Claude for up to 32,000, which that flag does not raise.
const RAISE =
  "--max-output-tokens <number>, for Claude the variable OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS";
/** The next step inside a chat, and for a command that is run once. */
export const REPLIES_CUT_IN_CHAT = `${SMALLER} If the model can write longer replies, start the chat again with a higher limit (${RAISE}). Or choose another model with /model.`;
export const REPLIES_CUT_AGAIN = `${SMALLER} If the model can write longer replies, raise the limit (${RAISE}). Or use another --model.`;
