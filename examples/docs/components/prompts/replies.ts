// Recorded OpenAI replies for the prompts page, in OpenAI's own wire format.
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** One reply with this text. */
export function reply(text: string, id = "01"): ReplayExchange {
  return replyExchange(MODEL, { id, text });
}
