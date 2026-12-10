// The recorded turns of the judgement example. The desk answers wrongly once, then correctly; the
// skeptic finds the flaw in the first answer and accepts the second. With `echo`, the skeptic's
// provider hands back the prompt it was sent, as a misrouted or stub provider does.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const WRONG = "Order A-7 is cancelled.";
export const RIGHT = "Order A-7 was already refunded, so there is nothing to cancel.";

export function responder({ echo = false } = {}) {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("Find the flaw")) {
      const prompt = lastUserText(view);
      if (echo) return { text: prompt };
      return prompt.includes(`CLAIMED SOLUTION:\n${WRONG}`)
        ? { text: "VERDICT: WRONG\nFLAW: lookup_order shows A-7 was refunded, not cancelled." }
        : { text: "VERDICT: CORRECT" };
    }
    if (view.toolResults.length === 0) {
      return { toolCalls: [{ id: "c1", name: "lookup_order", arguments: { order: "A-7" } }] };
    }
    const repaired = view.messages.some((message) => message.text.includes("refunded, not cancelled"));
    return { text: repaired ? RIGHT : WRONG };
  };
}
