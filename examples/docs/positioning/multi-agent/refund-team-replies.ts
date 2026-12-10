// The recorded model turns the refund-team example runs against: OpenAI Responses wire, served by
// content (routed replay), because the tree's two parts call the model at the same time. Each
// reply is picked from what the request shows: the agent's instructions, the node's goal, whether
// the check rejected an earlier attempt, and how many tool results the conversation holds.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { CHARGES_GOAL, ORDER_GOAL, TICKET } from "./refund-team.ts";

export const MODEL = "openai:gpt-4o-mini";
export const REJECTED = "YOUR PREVIOUS ATTEMPT WAS REJECTED";
export const ANSWER = "Ada, we refunded the duplicate 42 USD charge on order A-1001.";
export const HELD = "Ada, a person will review your refund for order A-1001 today.";

const call = (id: string, name: string, args: Record<string, unknown>): ReplyOptions => ({
  toolCalls: [{ id, name, arguments: args }]
});

/** The investigator: what it does on each node, turn by turn. */
function investigator(view: ModelRequestView): ReplyOptions {
  const task = lastUserText(view);
  const turn = view.toolResults.length;
  if (task === TICKET) {
    // Alone on the whole ticket: it reads the order and answers without itemizing any charge.
    if (turn === 0) return call("c_alone", "get_order", { order: "A-1001" });
    return { text: '{"refund_usd":0}' };
  }
  if (task.startsWith(CHARGES_GOAL) && !task.includes(REJECTED)) {
    // First attempt: it reads page 1 and misses that there is a page 2.
    if (turn === 0) return call("c_p1", "list_charges", { order: "A-1001", page: 1 });
    return { text: '{"charges":[{"id":"ch_1","usd":42}]}' };
  }
  if (task.startsWith(CHARGES_GOAL)) {
    // Retry with the check's evidence: it pages through every charge.
    if (turn === 0) return call("c_r1", "list_charges", { order: "A-1001", page: 1 });
    if (turn === 1) return call("c_r2", "list_charges", { order: "A-1001", page: 2 });
    return { text: '{"charges":[{"id":"ch_1","usd":42},{"id":"ch_2","usd":42}]}' };
  }
  if (task.startsWith(ORDER_GOAL)) {
    if (turn === 0) return call("c_o", "get_order", { order: "A-1001" });
    return { text: '{"usd":42,"parcels":1}' };
  }
  throw new Error(`no recorded investigator turn for: ${task.slice(0, 80)}`);
}

/** The whole team. `refund` is what the refunds agent asks to pay (the policy decides). */
export function responder(refund: { charge: string; usd: number } = { charge: "ch_2", usd: 42 }) {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.includes("Answer from the billing tools only")) return investigator(view);
    if (view.system.includes("Pay what the verified finding in memory says")) {
      if (view.toolResults.length === 0) return call("c_refund", "issue_refund", refund);
      return { text: view.toolResults[0]!.output.includes('"refunded":true') ? ANSWER : HELD };
    }
    throw new Error(`no recorded turn for system prompt: ${view.system.slice(0, 80)}`);
  };
}
