// The recorded model turns the durable-run examples on the page run against (wire replay).
import { MODELS } from "../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const TRIAGE_REPLY = "Billing, high urgency: refund the duplicate charge today.";

/** One turn of the triage agent, for one queued ticket. */
export const triageExchanges = [
  replyExchange(MODELS.openai, { id: "11", text: TRIAGE_REPLY }, {
    system: "Reply with the ticket's category and urgency in one sentence.",
    userIncludes: ["Ticket 102: I was charged twice for one order."]
  })
];
