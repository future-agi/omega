// Challenge 1 of "Build a web chat app": orders over $100 are cancelled by phone only. A policy runs
// before the person: it refuses those cancels itself, and the page is asked about the rest.
import { ORDERS } from "../01-stream-a-turn.ts";
import type { Approvals } from "../04-ask-before-acting.ts";

export function refuseLargeCancels(approvals: Approvals, limitUsd = 100): Approvals {
  return {
    ...approvals,
    ask(send, signal) {
      const person = approvals.ask(send, signal);
      return (request, context) => {
        const order = ORDERS[String(request.arguments.orderId)];
        if (request.toolName === "cancel_order" && order !== undefined && order.totalUsd > limitUsd) {
          const reason = `Orders over $${limitUsd} are cancelled by phone, not in the chat.`;
          return { approved: false, reason, reviewerId: "cancel-policy" }; // (1)
        }
        return person(request, context); // (2)
      };
    }
  };
}
