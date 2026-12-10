// The recorded model turns the "Route tickets to specialist agents" example runs against (wire
// replay). The test and the output script both import them, so the page's output block and the
// test agree on every reply. Each exchange checks which specialist was asked (its system prompt)
// and which ticket it was shown.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";
import { TICKETS, classifier, specialists } from "./route-to-specialists.ts";

export const REPLIES = {
  oncall: "I check the load balancer health first, then page the incident channel.",
  billing: "I refund the duplicate charge and confirm it by email.",
  general: "Open Settings, then Export, and choose CSV."
} as const;

type Specialist = keyof typeof REPLIES;

/** One model turn: `who` answers the ticket `id`, offered no tools. */
export function answer(n: number, who: Specialist, id: string): ReplayExchange {
  const ticket = TICKETS.find((item) => item.id === id);
  if (ticket === undefined) throw new Error(`No ticket ${id}`);
  return replyExchange(MODELS.openai, { id: `r${n}`, text: REPLIES[who] }, {
    system: specialists[who].instructions,
    tools: [],
    userIncludes: [ticket.text]
  });
}

/** The four tickets in order: billing, on-call, both (on-call first), then the fallback. */
export const routedExchanges: readonly ReplayExchange[] = [
  answer(1, "billing", "T-1001"),
  answer(2, "oncall", "T-1002"),
  answer(3, "oncall", "T-1003"),
  answer(4, "billing", "T-1003"),
  answer(5, "general", "T-1004")
];

/** The classifier's label for ticket `id`, as the model wrote it. */
export function classified(n: number, id: string, label: string): ReplayExchange {
  const ticket = TICKETS.find((item) => item.id === id);
  if (ticket === undefined) throw new Error(`No ticket ${id}`);
  return replyExchange(MODELS.openai, { id: `c${n}`, text: label }, {
    system: classifier.instructions,
    tools: [],
    userIncludes: [ticket.text]
  });
}

/** Model routing: a clean label reaches its branch; "Billing." matches no branch and falls back. */
export const classifiedExchanges: readonly ReplayExchange[] = [
  classified(1, "T-1001", "billing"),
  answer(6, "billing", "T-1001"),
  classified(2, "T-1002", "outage"),
  answer(7, "oncall", "T-1002"),
  classified(3, "T-1003", "Billing."),
  answer(8, "general", "T-1003"),
  classified(4, "T-1004", "other"),
  answer(9, "general", "T-1004")
];
