/**
 * @module harness-os/deliverables/json-reply
 *
 * `askForJsonObject` — the one model call the JSON deliverable engines (doc, sheet, deck) make, with ONE repair
 * turn. When the reply holds no complete JSON object (prose, a refusal, an object cut off at the output cap), the
 * same request is sent again with that reply as the assistant turn and a user turn asking for only the object,
 * short enough to finish. A blank reply is not quoted (an empty assistant turn is refused by some vendors): the
 * ask is added to the last user turn instead. A model-call failure is NOT repaired (it propagates; the engine
 * turns it into its own `generation_failed`), and an aborted signal stops before the repair turn.
 */

import type { ContentPart, JsonObject, Message, ModelProvider, ModelRequest } from "../../types.js";

/** The user turn of the repair request. */
export const DELIVERABLE_JSON_REPAIR_INSTRUCTION =
  "That reply was not one complete JSON object (it may have been cut off at the output limit). Reply again with " +
  "ONLY the JSON object, minified on one line (no indentation, no line breaks): no prose, no markdown fence, no " +
  "thinking. Shorten long texts so the whole object fits, but keep every given row, name and number; name in " +
  "\"leftOut\" what still does not fit.";

/** The longest earlier reply quoted back in the repair turn, in characters. */
const MAX_QUOTED_REPLY = 8_000;

/** What {@link askForJsonObject} got: the parsed object (absent when no reply held one), the last text, the calls made. */
export interface JsonObjectReply {
  readonly parsed?: JsonObject;
  /** The text of the last reply (the repair reply when one ran). */
  readonly text: string;
  /** Model calls made: 1, or 2 when the repair turn ran. */
  readonly calls: number;
}

/**
 * Send `request`, extract a JSON object from the reply with `extract`, and when there is none send ONE repair
 * request. Throws whatever the provider throws.
 */
export async function askForJsonObject(
  provider: Pick<ModelProvider, "generate">,
  request: ModelRequest,
  extract: (text: string) => JsonObject | undefined
): Promise<JsonObjectReply> {
  request = maskModelRequestForProvider(request); const first = replyText((await provider.generate(request)).content);
  const parsed = extract(first);
  if (parsed !== undefined) {
    return { parsed, text: first, calls: 1 };
  }
  if (request.signal?.aborted === true) {
    return { text: first, calls: 1 };
  }
  const second = replyText((await provider.generate(repairRequest(refreshProviderRequestMask(request), first))).content);
  const repaired = extract(second);
  return repaired !== undefined ? { parsed: repaired, text: second, calls: 2 } : { text: second, calls: 2 };
}

/** The repair request: the original request with the refused reply and the repair ask appended. */
export function repairRequest(request: ModelRequest, refused: string): ModelRequest {
  const quoted = refused.trim();
  if (quoted.length > 0) {
    const assistant: Message = { role: "assistant", content: textStart(quoted, MAX_QUOTED_REPLY) };
    const user: Message = { role: "user", content: DELIVERABLE_JSON_REPAIR_INSTRUCTION };
    return carryProviderRequestMask(request, { ...request, messages: [...request.messages, assistant, user] });
  }
  const messages = [...request.messages];
  const last = messages.length - 1;
  const tail = messages[last];
  if (tail !== undefined && tail.role === "user" && typeof tail.content === "string") {
    messages[last] = { ...tail, content: `${tail.content}\n\n${DELIVERABLE_JSON_REPAIR_INSTRUCTION}` };
  } else {
    messages.push({ role: "user", content: DELIVERABLE_JSON_REPAIR_INSTRUCTION });
  }
  return carryProviderRequestMask(request, { ...request, messages });
}

/** Flatten a model response `content` (string or content parts) to text. */
export function replyText(content: string | readonly ContentPart[] | unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .join("");
  }
  return "";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskModelRequestForProvider, carryProviderRequestMask, refreshProviderRequestMask } from "../../provider-secret-mask.js";
import { textStart } from "../../society-text-cut.js";
