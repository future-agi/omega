// The words a chat tool call's result reads as, so a person reads an answer and not a JSON block. An ask_agent or
// ask_agent_result call with an answer reads as that answer (core's AskAgentResult `answer`); an ask that got no answer
// reads as its plain `message`; an answer cut at the server's size limit reads as its first characters, from the
// call's done outcome. Any other result that is a single text field reads as that text. Anything else has no
// words here and the row keeps its JSON. An answered ask's answer also reads as a one-line preview (askAnswerPreview),
// shown under the ask's row in the chat.

import { ASK_TOOLS, ownText } from "../calls/ask-words.js";
import { own } from "../deployment/stop-words.js";
import type { StudioAskOutcome, StudioChatToolCall } from "@omega/studio-protocol/client";

export interface ToolAnswer {
  /** "Answer" for an ask's answer, "Result" for other words. */
  readonly heading: string;
  readonly text: string;
}


/**
 * Whether an ask's result is an answer: its own status "done", or, for a result over the server's size limit (cut to
 * `{ studioTruncated, preview, characters, answer }`, the answer's first characters in `answer`), the call's done outcome.
 */
function answered(result: object, ask: StudioAskOutcome | undefined): boolean {
  return own(result, "status") === "done" || (own(result, "studioTruncated") === true && ask?.status === "done");
}

export function toolAnswer(call: StudioChatToolCall): ToolAnswer | undefined {
  const result = call.result;
  if (call.error !== null || typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  if (call.ask !== undefined || ASK_TOOLS.has(call.name)) {
    const status = own(result, "status");
    if (answered(result, call.ask)) {
      const answer = ownText(result, "answer");
      return answer === undefined ? undefined : { heading: "Answer", text: answer };
    }
    if (status === "running") return undefined;
    const message = ownText(result, "message");
    return message === undefined ? undefined : { heading: "Result", text: message };
  }
  const keys = Object.keys(result);
  const text = keys.length === 1 ? ownText(result, keys[0]!) : undefined;
  return text === undefined ? undefined : { heading: "Result", text };
}

/** How many characters an ask's answer preview keeps, the "…" included. */
export const ASK_PREVIEW_CHARS = 140;

/**
 * An answered ask's answer (an ask_agent or ask_agent_result result with status "done" and a text `answer`, or a result
 * cut at the server's size limit whose call's outcome `ask` is done) as one line: its line breaks and runs of spaces read
 * as one space, and a line over 140 characters is cut to 139 with "…" after. `full` is the answer as it came (a cut
 * result's first characters). Undefined for any other result (timed out, refused, not sent, no answer text).
 */
export function askAnswerPreview(result: unknown, ask?: StudioAskOutcome): { readonly line: string; readonly full: string } | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result) || !answered(result, ask)) return undefined;
  const full = ownText(result, "answer");
  if (full === undefined) return undefined;
  const line = full.replace(/\s+/g, " ").trim();
  return { line: line.length <= ASK_PREVIEW_CHARS ? line : `${line.slice(0, ASK_PREVIEW_CHARS - 1).trimEnd()}…`, full };
}
