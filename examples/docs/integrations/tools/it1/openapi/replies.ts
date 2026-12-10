// Recorded OpenAI replies for the OpenAPI page's minimal example: a getOrder call, then the answer.
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const LOOK_UP_ORDER = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_1", name: "getOrder", arguments: { path: { id: "A-2" } } }] },
    { tools: ["getOrder", "cancelOrder", "listOrders", "createOrder", "getLabel", "dailyReport", "status"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "Order A-2 has shipped." },
    { toolResultIncludes: ['"status":"shipped"'] }
  )
];
