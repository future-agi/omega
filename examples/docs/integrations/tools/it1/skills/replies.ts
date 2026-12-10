// A recorded OpenAI reply for the Skills page's minimal example.
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

export const ANSWER = [
  replyExchange(
    MODELS.openai,
    { id: "01", text: "Order A-17 is past the 30-day window, so I can offer store credit instead." },
    { tools: [], userIncludes: ["40 days ago"] }
  )
];

// The held-out eval runs the probe without the skill first, then with it: one reply each.
const WITHOUT_SKILL = "Answer customers in one sentence.";
const WITH_SKILL = "Answer customers in one sentence.\n\nAfter 30 days, offer store credit instead of a refund.";

/** The skill changes the answer: the probe fails without it and passes with it. */
export const HELD_OUT_GAIN = [
  replyExchange(MODELS.openai, { id: "h1", text: "Yes, I will refund order A-17 today." }, { system: WITHOUT_SKILL, tools: [] }),
  replyExchange(MODELS.openai, { id: "h2", text: "Order A-17 is past 30 days, so I can offer store credit." }, { system: WITH_SKILL, tools: [] })
];

/** The agent already answers well without the skill: no gain. */
export const HELD_OUT_NO_GAIN = [
  replyExchange(MODELS.openai, { id: "h3", text: "After 30 days I can offer store credit." }, { system: WITHOUT_SKILL, tools: [] }),
  replyExchange(MODELS.openai, { id: "h4", text: "Order A-17 is past 30 days, so I can offer store credit." }, { system: WITH_SKILL, tools: [] })
];
