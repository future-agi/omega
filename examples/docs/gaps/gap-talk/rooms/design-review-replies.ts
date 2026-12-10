// The recorded model turns of the design-review example, served by content (routed replay): the
// chair's pick depends on the candidates it was offered; each reviewer answers by role.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const SAID = {
  architect:
    "The hosted page keeps card data off our servers; we only handle the redirect back to /orders.",
  security:
    "It shrinks our PCI scope, but payment status must come from signed webhooks, " +
    "not the redirect.",
  cost: "At 30,000 orders a month the 0.4% fee is about $1,100, which fits the payments budget."
} as const;

const SYSTEM: Record<keyof typeof SAID, string> = {
  architect: "You are the architect",
  security: "You are the security reviewer",
  cost: "You are the cost reviewer"
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.system.startsWith("You chair a design review")) {
      const first = lastUserText(view).includes("One of: architect,security");
      return { text: first ? "architect" : "cost" };
    }
    for (const role of ["architect", "security", "cost"] as const) {
      if (view.system.startsWith(SYSTEM[role])) return { text: SAID[role] };
    }
    throw new Error(`no recorded turn for system prompt: ${view.system.slice(0, 80)}`);
  };
}
