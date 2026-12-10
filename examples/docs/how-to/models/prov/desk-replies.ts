// The recorded vendor turns the mixed-provider desk runs against in CI: no key, no network. Triage
// answers in Groq's Chat Completions format, billing in Anthropic's Messages format and the case note
// in OpenAI's Responses format. Each exchange also says what its request must show the model.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, type ToolCallReply } from "@omega/core/testing";

const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

export const QUESTION = "I was charged twice for invoice INV-7. Please refund it.";
export const HANDOFF_REASON = "Duplicate charge on invoice INV-7.";
export const BILLING_ANSWER =
  "I refunded the duplicate $19 charge on invoice INV-7 to your original card. " +
  "It reaches your statement within five business days.";
export const NOTE = "INV-7: duplicate $19 charge refunded to the original card, as Ada prefers.";
// Next to the other agents, each agent is also offered the ask tools.
export const BILLING_TOOLS = ["lookup_invoice", "issue_refund", "ask_agent", "ask_agent_result"];

export interface RoleModels {
  readonly triage: string;
  readonly billing: string;
  readonly notes: string;
}

/** The model each role runs on in CI: three vendors, three wire formats. */
export const ROLE_MODELS: RoleModels = { triage: MODELS.groq, billing: MODELS.anthropic, notes: MODELS.openai };

/** One desk conversation and its case note: five model calls. `amount` is what billing refunds. */
export function deskExchanges({ amount = 19, models = ROLE_MODELS }: { amount?: number | undefined; models?: RoleModels } = {}): ReplayExchange[] {
  return [
    replyExchange(models.triage, {
      id: "t1",
      text: "Let me pass you to billing.",
      toolCalls: [call("call_t1", "omega_handoff", { agent: "billing", reason: HANDOFF_REASON })]
    }, { tools: ["ask_agent", "ask_agent_result", "omega_handoff"], userIncludes: [QUESTION] }),
    replyExchange(models.billing, {
      id: "b1",
      toolCalls: [call("toolu_b1", "lookup_invoice", { invoiceId: "INV-7" })]
    }, { tools: BILLING_TOOLS, userIncludes: [QUESTION] }),
    replyExchange(models.billing, {
      id: "b2",
      toolCalls: [call("toolu_b2", "issue_refund", { invoiceId: "INV-7", amount })]
    }, { tools: BILLING_TOOLS, toolResultIncludes: ['"charges":[19,19]'] }),
    replyExchange(models.billing, { id: "b3", text: BILLING_ANSWER }, {
      tools: BILLING_TOOLS,
      toolResultIncludes: [amount === 19 ? '"refunded":19' : "A manager reviews refunds"]
    }),
    replyExchange(models.notes, { id: "n1", text: NOTE }, { tools: ["ask_agent", "ask_agent_result"], userIncludes: [BILLING_ANSWER] })
  ];
}
