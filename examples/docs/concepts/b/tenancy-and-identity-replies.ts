// The recorded OpenAI replies for tenancy-and-identity.ts: one answer per run, in run order (alice,
// bob, no userId). Shared by the test and by the output script the page re-runs.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const PLAN_FACT = "Alice is on the Pro plan, billed yearly.";

export const TENANCY_EXCHANGES: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "You are on the Pro plan, billed yearly." }),
  replyExchange(MODELS.openai, { id: "02", text: "I have no plan on record for you." }),
  replyExchange(MODELS.openai, { id: "03", text: "I have no plan on record for you." })
];
