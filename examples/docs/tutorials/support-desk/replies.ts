// The recorded OpenAI turns the support-desk steps run against in CI: no key, no network. Each
// exchange also says what its request must show the model (tools, system prompt, messages, tool
// results), so a step that sends the wrong thing fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation) =>
  replyExchange(MODELS.openai, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

export const BILLING_TOOLS = ["lookup_order", "issue_refund"];
/** Billing on the desk, next to the other agents: its tools and the ask tools. */
export const DESK_BILLING_TOOLS = [...BILLING_TOOLS, "ask_agent", "ask_agent_result"];
export const REFUND_REQUEST = "I was charged twice for order A-1042. Please refund the extra charge.";
export const REFUNDED = "I refunded the duplicate 42.00 charge on order A-1042.";
export const TAKEOVER = "Someone logged in to my account from another country.";

/** Step 1: billing looks the order up, then answers from the tool result. */
export const STEP1: readonly ReplayExchange[] = [
  turn("s1-1", { calls: [call("call_lookup", "lookup_order", { orderId: "A-1042" })] }, {
    tools: ["lookup_order"],
    userIncludes: ["Was I charged twice for order A-1042?"]
  }),
  turn("s1-2", { text: "Yes: order A-1042 was charged twice, 42.00 each time." }, {
    toolResultIncludes: ['"charges":[42,42]']
  })
];

/** Billing handles one refund request: look up, refund, answer. `start` numbers the ids. */
export function billingRefund(start: number, orderId: string, amount: number, answer: string, expect: ReplayExpectation = {}, tools: readonly string[] = BILLING_TOOLS): ReplayExchange[] {
  return [
    turn(`b${start}`, { calls: [call(`call_lookup_${start}`, "lookup_order", { orderId })] }, { tools: [...tools], ...expect }),
    turn(`b${start + 1}`, { calls: [call(`call_refund_${start}`, "issue_refund", { orderId, amount })] }, {
      tools: [...tools],
      toolResultIncludes: [`"orderId":"${orderId}"`]
    }),
    turn(`b${start + 2}`, { text: answer }, {
      toolResultIncludes: [amount === 42 ? '"refunded":42' : "A manager reviews other refunds."]
    })
  ];
}

export const REFUSED = "I can't refund order A-1043 myself: a manager reviews refunds that are not duplicate charges.";

/** Step 2: one approved refund, one refused. */
export const STEP2: readonly ReplayExchange[] = [
  ...billingRefund(1, "A-1042", 42, REFUNDED, { userIncludes: [REFUND_REQUEST] }),
  ...billingRefund(4, "A-1043", 120, REFUSED, { userIncludes: ["Please refund order A-1043."] })
];

/** Triage's turn: one omega_handoff call. */
export function handoff(id: string, agent: string, reason: string, question: string): ReplayExchange {
  return turn(id, { text: "Let me pass you to the right team.", calls: [call(`call_${id}`, "omega_handoff", { agent, reason })] }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: [question]
  });
}

/** The refund conversation through the desk: triage hands off, billing refunds. */
export const ROUTED_REFUND: readonly ReplayExchange[] = [
  handoff("t1", "billing", "Duplicate charge on order A-1042.", REFUND_REQUEST),
  ...billingRefund(11, "A-1042", 42, REFUNDED, {
    userIncludes: [REFUND_REQUEST, "Continue this task. Handoff context: Duplicate charge on order A-1042."]
  }, DESK_BILLING_TOOLS)
];

/** Step 3: the refund is routed to billing; the takeover is held before security runs. */
export const STEP3: readonly ReplayExchange[] = [
  ...ROUTED_REFUND,
  handoff("t2", "security", "Possible account takeover.", TAKEOVER)
];

export const WHEN = "Thanks. When will I see the money?";
export const WHEN_ANSWER = "Within 5 business days, on the card you paid with.";

/** Step 4: turn 2 goes straight to billing, which is sent turn 1 as history. */
export const STEP4: readonly ReplayExchange[] = [
  ...ROUTED_REFUND,
  turn("m1", { text: WHEN_ANSWER }, { tools: DESK_BILLING_TOOLS, userIncludes: [REFUND_REQUEST, WHEN] })
];
