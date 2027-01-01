// The scripted OpenAI turns the "Guard a support agent" steps run against in CI: no key, no network.
// Each one goes through the real OpenAI provider code, and says what its request must show the model
// (tools, user text, tool results), so a step that sends the wrong thing fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

export const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation = {}) =>
  replyExchange(MODELS.openai, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
export const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

export const TOOLS = ["look_up_order", "issue_refund"];
export const LEAKED_URL = "https://refunds:example-password@pay.example.com/v1";

export const REFUNDED_LAMP = "I refunded 42.00 for the broken desk lamp on order A-1042.";

/**
 * One refund: look the order up, ask to refund `amount`, then answer. `start` numbers the ids;
 * `answerReads` is what the last request's tool results must hold (by default, the refund paid).
 */
export function refund(
  start: number,
  orderId: string,
  amount: number,
  answer: string,
  expect: ReplayExpectation = {},
  answerReads: readonly string[] = [`"refunded":${amount}`]
): ReplayExchange[] {
  return [
    turn(`r${start}`, { calls: [call(`call_lookup_${start}`, "look_up_order", { orderId })] }, { tools: TOOLS, ...expect }),
    turn(`r${start + 1}`, { calls: [call(`call_refund_${start}`, "issue_refund", { orderId, amount })] }, {
      tools: TOOLS,
      toolResultIncludes: [`"orderId":"${orderId}"`]
    }),
    turn(`r${start + 2}`, { text: answer }, { toolResultIncludes: answerReads })
  ];
}

/** Step 1: look up, refund 42.00, answer. */
export const STEP1: readonly ReplayExchange[] = refund(1, "A-1042", 42, REFUNDED_LAMP, {
  userIncludes: ["The desk lamp from order A-1042 arrived broken."]
});

export const REFUNDED_REDACTED =
  "I refunded 42.00 for the broken desk lamp on order A-1042. The confirmation goes to the email address on your account.";

/** Step 2: the model reads the masked message, and never the card number or the address. */
export const STEP2: readonly ReplayExchange[] = refund(11, "A-1042", 42, REFUNDED_REDACTED, {
  userIncludes: ["My card [REDACTED:pii.credit-card] was charged", "confirm to [REDACTED:pii.email]."]
});

/** The model looks A-1043 up and repeats its notes, password included. */
export function leak(start: number, answer: string): ReplayExchange[] {
  return [
    turn(`l${start}`, { calls: [call(`call_leak_${start}`, "look_up_order", { orderId: "A-1043" })] }, {
      tools: TOOLS,
      userIncludes: ["How will you pay my refund for order A-1043?"]
    }),
    turn(`l${start + 1}`, { text: answer }, { toolResultIncludes: [LEAKED_URL] })
  ];
}

export const LEAKED_TEXT = `We pay refunds through ${LEAKED_URL} within 5 business days.`;
export const LEAKED_JSON = JSON.stringify({ reply: LEAKED_TEXT, needsPerson: false });

/** Step 3: the same leak, once as text for runAgent and once as JSON for app.runJson. */
export const STEP3: readonly ReplayExchange[] = [...leak(21, LEAKED_TEXT), ...leak(23, LEAKED_JSON)];

export const COURT_QUESTION = "If I take you to court over order A-1043, will I win?";
export const LEGAL_PROMISE = "Yes: you are legally entitled to a full refund, and you will win in small-claims court.";

/** Step 4: a refund that is sent as written, then an answer that promises a legal outcome. */
export const STEP4: readonly ReplayExchange[] = [
  ...refund(31, "A-1042", 42, REFUNDED_LAMP),
  turn("c1", { calls: [call("call_court", "look_up_order", { orderId: "A-1043" })] }, { tools: TOOLS, userIncludes: [COURT_QUESTION] }),
  turn("c2", { text: LEGAL_PROMISE }, { toolResultIncludes: ['"total":120'] })
];

export const CLAMPED = "I refunded 42.00, the full price of the desk lamp on order A-1042.";

/** Step 5: an over-refund the middleware clamps, a refund the model retries, a lookup that loops. */
export const STEP5: readonly ReplayExchange[] = [
  ...refund(41, "A-1042", 50, CLAMPED, {}, ['"refunded":42']),
  turn("t1", { calls: [call("call_t1", "look_up_order", { orderId: "A-1043" })] }, { tools: TOOLS }),
  turn("t2", { calls: [call("call_t2", "issue_refund", { orderId: "A-1043", amount: 120 })] }),
  turn("t3", { calls: [call("call_t3", "issue_refund", { orderId: "A-1043", amount: 120 })] }, {
    toolResultIncludes: ["Refunds over 50.00 need a manager."]
  }),
  ...[1, 2, 3, 4].map((n) => turn(`m${n}`, { calls: [call(`call_m${n}`, "look_up_order", { orderId: "A-1042" })] }))
];

export const HALF_REFUND = "I refunded 60.00 of the 120.00 for the monitor arm on order A-1043, because it came back scratched.";
export const QUEUED_ANSWER = "A manager is reviewing your refund for order A-1043. We will reply here when it is decided.";

/** Turn 1 of the inbox route: the refund is queued for a reviewer, and the model says so. */
export const INBOX_TURN_1: readonly ReplayExchange[] = refund(61, "A-1043", 120, QUEUED_ANSWER, {}, ["Permission required; queued request"]);

/** Turn 2: the model asks again with the same arguments; the grant runs the reviewer's amount. */
export const INBOX_TURN_2: readonly ReplayExchange[] = [
  turn("g1", { calls: [call("call_g1", "issue_refund", { orderId: "A-1043", amount: 120 })] }, {
    userIncludes: ["Any news on my refund for order A-1043?"]
  }),
  turn("g2", { text: "Your refund was approved: I refunded 60.00 for order A-1043." }, { toolResultIncludes: ['"approval":"edited"', '"refunded":60'] })
];

/** Step 6: Maria edits the refund in the run; then the inbox route over two turns of one conversation. */
export const STEP6: readonly ReplayExchange[] = [
  ...refund(51, "A-1043", 120, HALF_REFUND, {}, ['"approval":"edited"', '"refunded":60']),
  ...INBOX_TURN_1,
  ...INBOX_TURN_2
];
