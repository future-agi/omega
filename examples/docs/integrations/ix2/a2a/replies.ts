// Recorded OpenAI replies for the A2A page's agent example: the model calls ask_fx_desk, then answers
// from the remote agent's quote. No key and no network: the replay serves these to the real OpenAI
// provider code, and the A2A call goes to the stand-in peer on 127.0.0.1.
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const ASK_FX_DESK = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_1", name: "ask_fx_desk", arguments: { request: "250 USD to EUR" } }] },
    { tools: ["ask_fx_desk"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "250 US dollars is 230.00 euros at today's rate of 0.92." },
    { toolResultIncludes: ["250 USD = 230.00 EUR at 0.92"] }
  )
];
