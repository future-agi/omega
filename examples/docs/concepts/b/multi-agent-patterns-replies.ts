// The recorded OpenAI replies for multi-agent-patterns.ts, in call order. Run 1 (maxHandoffs 0):
// triage calls omega_handoff and the run ends. Run 2 (maxHandoffs 1): triage calls omega_handoff
// again, then the billing agent answers with the conversation so far.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const QUESTION = "Why was I charged twice?";
export const REASON = "the customer reports a duplicate charge";
export const BILLING_ANSWER = "A duplicate charge is refunded in full within 5 business days.";
export const TRIAGE_INSTRUCTIONS = "Never answer yourself. Hand billing questions to billing with omega_handoff.";
export const BILLING_INSTRUCTIONS = "Answer billing questions in one sentence.";

const handoffCall = (id: string) =>
  replyExchange(
    MODELS.openai,
    { id, toolCalls: [{ id: `call_${id}`, name: "omega_handoff", arguments: { agent: "billing", reason: REASON } }] },
    { tools: ["ask_agent", "ask_agent_result", "omega_handoff"], system: TRIAGE_INSTRUCTIONS, userIncludes: [QUESTION] }
  );

export const HANDOFF_EXCHANGES: readonly ReplayExchange[] = [
  handoffCall("01"),
  handoffCall("02"),
  replyExchange(
    MODELS.openai,
    { id: "03", text: BILLING_ANSWER },
    { tools: ["ask_agent", "ask_agent_result"], system: BILLING_INSTRUCTIONS, userIncludes: [QUESTION, REASON] }
  )
];
