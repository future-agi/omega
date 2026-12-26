// The recorded model turns the durable-run examples on the page run against (wire replay).
import { README_OPENAI_MODEL } from "../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const TRIAGE_REPLY = "Billing, high urgency: refund the duplicate charge today.";

/** One turn of the triage agent, for one queued ticket. */
export const triageExchanges = [
  replyExchange(README_OPENAI_MODEL, { id: "11", text: TRIAGE_REPLY }, {
    userIncludes: ["Ticket 102: I was charged twice for one order."]
  })
];
