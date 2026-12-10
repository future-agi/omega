// The scripted model for the living-agents examples, served by content (routed replay): each reply
// is chosen from what the request shows. It follows the instructions it is given, the way the page
// describes: with the lookup guard it calls lookup_order and answers from the tool result; told to
// answer at once, or with no guard, it guesses "shipped"; it knows the refund window only when the
// instructions state it. No key and no network: the real provider code parses every reply.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { ANSWER_FAST, LOOK_IT_UP, REFUND_WINDOW } from "./desk.ts";

export const MODEL = "openai:gpt-4o-mini";

/** Answers one request of the order desk from its system prompt, question and tool results. */
export function deskResponder() {
  let calls = 0;
  return (view: ModelRequestView): ReplyOptions => {
    const question = lastUserText(view);
    const orderId = /\b([A-Z]-\d+)\b/.exec(question)?.[1];
    if (orderId !== undefined) {
      const looksUp = view.system.includes(LOOK_IT_UP) && !view.system.includes(ANSWER_FAST);
      if (!looksUp) return { text: "shipped" };
      const result = view.toolResults.at(-1);
      if (result === undefined) {
        calls += 1;
        const call = { id: `call_${calls}`, name: "lookup_order", arguments: { orderId } };
        return { toolCalls: [call] };
      }
      const status = /"status":\s*"(\w+)"/.exec(result.output)?.[1];
      return { text: status ?? "unknown" };
    }
    return { text: view.system.includes(REFUND_WINDOW) ? "within 30 days" : "no refunds" };
  };
}
