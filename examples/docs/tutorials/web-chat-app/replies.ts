// The recorded OpenAI turns the web chat steps run against in CI: no key, no network. Each exchange
// also says what its request must show the model (tools, messages, tool results), so a step that
// sends the wrong thing fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation) =>
  replyExchange(MODELS.openai, {
    id,
    ...(reply.text !== undefined ? { text: reply.text } : {}),
    ...(reply.calls ? { toolCalls: reply.calls } : {})
  }, { stream: true, ...expect });
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

export const WHERE = "Where is my order A-1042?";
export const SHIPPED = "Order A-1042, a desk lamp, has shipped.";
export const HOW_MUCH = "How much did it cost?";
export const COST = "The desk lamp cost $42.00.";
export const CANCEL = "Please cancel order A-1042.";
export const CANCELLED = "Order A-1042 is cancelled, and $42.00 is on its way to your store credit.";
export const CANCEL_CHAIR = "Cancel order A-1043 as well.";
export const KEPT = "All right: order A-1043 stays as it is.";
export const FIND = "Find my order.";

/** Step 1: look the order up, then answer from the tool's result. */
export const STEP1: readonly ReplayExchange[] = [
  turn("s1-1", { calls: [call("call_lookup", "lookup_order", { orderId: "A-1042" })] }, {
    tools: ["lookup_order"],
    userIncludes: [WHERE]
  }),
  turn("s1-2", { text: SHIPPED }, { toolResultIncludes: ['"status":"shipped"'] })
];

/** Step 3, turn 2: the model is sent turn 1, its tool call and result included, as history. */
export const STEP3: readonly ReplayExchange[] = [
  ...STEP1,
  turn("s3-1", { text: COST }, {
    tools: ["lookup_order"],
    userIncludes: [WHERE, HOW_MUCH],
    toolResultIncludes: ['"totalUsd":42']
  })
];

/** The model asks to cancel `orderId`, refunded to the card. */
export const cancelCall = (id: string, orderId: string, expect: ReplayExpectation = {}) =>
  turn(id, { calls: [call(`call_${id}`, "cancel_order", { orderId, refundTo: "card" })] }, {
    tools: ["lookup_order", "cancel_order"],
    ...expect
  });

/** Step 4: the customer approves the cancel with store credit, then rejects a second one. */
export const STEP4: readonly ReplayExchange[] = [
  cancelCall("s4-1", "A-1042", { userIncludes: [CANCEL] }),
  turn("s4-2", { text: CANCELLED }, { toolResultIncludes: ['"approval":"edited"', '"refundTo":"store_credit"'] }),
  cancelCall("s4-3", "A-1043", { userIncludes: [CANCEL, CANCEL_CHAIR] }),
  turn("s4-4", { text: KEPT }, { toolResultIncludes: ['"refusedBy":"operator"', "Keep this one."] })
];

/** Step 5: a model that looks the same order up again and again, `times` times. */
export function runaway(times: number): ReplayExchange[] {
  return Array.from({ length: times }, (_, index) =>
    turn(`s5-${index + 1}`, { calls: [call(`call_loop_${index + 1}`, "lookup_order", { orderId: "A-1042" })] }, {
      userIncludes: [FIND]
    })
  );
}
