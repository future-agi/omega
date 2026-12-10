// Recorded replies for portability.ts: for each vendor, in the vendor's own wire format, a call to
// lookup_order and then the answer. Each exchange also states what the request must carry.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const VENDORS = [MODELS.openai, MODELS.anthropic, MODELS.groq] as const;
export const ANSWER = "Order A-17 has shipped with DHL.";
export const INSTRUCTIONS = "Call lookup_order, then answer in one sentence.";

export const PORTABILITY_EXCHANGES: readonly ReplayExchange[] = VENDORS.flatMap((model, index) => [
  replyExchange(
    model,
    { id: `${index}a`, toolCalls: [{ id: `call_${index}`, name: "lookup_order", arguments: { orderId: "A-17" } }] },
    { tools: model === MODELS.anthropic ? ["lookup_order", "web_search", "web_fetch"] : ["lookup_order"], system: INSTRUCTIONS, userIncludes: ["Where is order A-17?"] }
  ),
  replyExchange(model, { id: `${index}b`, text: ANSWER }, { toolResultIncludes: ["shipped"] })
]);
