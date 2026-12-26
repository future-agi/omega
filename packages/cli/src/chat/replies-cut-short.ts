/**
 * What happened when a run ended because the model's output limit cut too many replies in the middle of a tool call (the
 * core's `OMEGA_OUTPUT_LIMIT_REPEATED`); undefined for any other failure. Each of them was paid for, and the next one would be
 * cut at the same place.
 */
export function repliesCutCause(message: string): string | undefined {
  const inARow = /\breply reached its output limit \d+ times (in a row )?in the middle\b/u.exec(
    message,
  );
  if (inARow === null) return undefined;
  return inARow[1] === undefined ? TEN_REPLIES_CUT : THREE_REPLIES_CUT;
}

export const THREE_REPLIES_CUT = "three replies in a row were cut off before they were complete";
export const TEN_REPLIES_CUT =
  "ten replies were cut off before they were complete, and no step between them got anything done";
const SMALLER =
  "Nothing in them was done; what was done before them is kept. Ask for it in smaller parts, such as one section of a file at a time.";
const RAISE = "--max-output-tokens <number>";
/** The next step inside a chat, and for a command that is run once. */
export const REPLIES_CUT_IN_CHAT = `${SMALLER} If the model can write longer replies, start the chat again with a higher limit (${RAISE}). Or choose another model with /model.`;
export const REPLIES_CUT_AGAIN = `${SMALLER} If the model can write longer replies, raise the limit (${RAISE}). Or use another --model.`;
