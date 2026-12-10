// The recorded OpenAI reply the context-pack agent example runs against: no key, no network.
import { replyExchange } from "@omega/core/testing";

export const ANSWER = "A manager signs any refund over 500 USD.";

/** One model turn. The request must carry the question; the pack rides in the system prompt. */
export const REFUND_DESK = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: ANSWER }, {
    userIncludes: ["Who signs a refund approval?"],
    tools: []
  })
];
