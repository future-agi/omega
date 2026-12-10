// Recorded OpenAI replies for the evals page, in OpenAI's own wire format. Each eval case is one
// agent run, so a suite consumes one exchange per model call of every case, in case order.
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** A model turn that answers with this text. */
export function answer(text: string, id: string): ReplayExchange {
  return replyExchange(MODEL, { id, text });
}

/** A model turn that calls one tool. */
export function callTool(name: string, args: Record<string, string>, id: string): ReplayExchange {
  return replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });
}

/** The two cases of the smallest example: A-100 looks the order up; B-200 answers without it. */
export const ORDER_DESK_REPLIES: readonly ReplayExchange[] = [
  callTool("lookup_order", { orderId: "A-100" }, "01"),
  answer("Order A-100 has shipped.", "02"),
  answer("Order B-200 is processing.", "03")
];

/**
 * The runs on the evals page's "Keep suites and runs" section: the baseline desk answers B-200
 * without looking it up; the candidate looks both orders up.
 */
export const BASELINE_AND_CANDIDATE_REPLIES: readonly ReplayExchange[] = [
  callTool("lookup_order", { orderId: "A-100" }, "11"),
  answer("Order A-100 has shipped.", "12"),
  answer("Order B-200 is processing.", "13"),
  callTool("lookup_order", { orderId: "A-100" }, "21"),
  answer("Order A-100 has shipped.", "22"),
  callTool("lookup_order", { orderId: "B-200" }, "23"),
  answer("Order B-200 is processing.", "24")
];
