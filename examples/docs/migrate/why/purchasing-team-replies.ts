// The scripted model turns the "After the port" example runs against, in any vendor's wire format.
// The team's calls overlap (the three lines are priced in parallel), so each request is answered
// from what the model was shown on it, not from its position: the system prompt says which agent is
// asking, and the last user message and the tool results say which turn it is.
//
// The story: the buyer gets the kit total wrong twice (it misreads a price, then guesses), and the
// second request must carry the check's evidence. A model splits the order into three lines; each
// line's buyer calls quote once and multiplies. The purchaser orders the total it is given, and in a
// later session answers from the order it recalls.
import { lastUserText, type ModelRequestView, type ReplyOptions, type Responder } from "@omega/core/testing";
import { BUYER, ORDER, PURCHASER, SPLIT } from "./purchasing-team.ts";

export const LINES = ["3 x widget", "4 x gadget", "1 x gizmo"] as const;
export const WRONG_TOTALS = ["The total is $96.50.", "Sorry, the total is $104.00."] as const;
export const REFUSED_ANSWER = "Finance refused the order.";
export const PLACED_ANSWER = "Ordered kit K-9 as PO-1 for $106.50.";
export const LATER_ANSWER = "We paid $106.50 for kit K-9, order PO-1.";
export const NO_RECORD = "I have no record of that order.";

export interface TeamScript {
  /** The total the purchaser's model asks place_order for. The tree verifies 106.5. */
  readonly orderTotal?: number;
  /** Each line's buyer answers with a bare number ("37.50"), as a live model may. */
  readonly bareLineTotals?: boolean;
}

function unitPrice(view: ModelRequestView): number {
  return Number(/"unitUsd":\s*([\d.]+)/.exec(view.toolResults[0]?.output ?? "")?.[1]);
}

function quoteCall(sku: string) {
  return { id: `call_${sku}`, name: "quote", arguments: { sku } };
}

function buyer(view: ModelRequestView, user: string, script: TeamScript): ReplyOptions | undefined {
  if (user.startsWith(ORDER)) {
    if (user.includes("PREVIOUS ATTEMPT WAS REJECTED")) return { text: WRONG_TOTALS[1] };
    if (view.toolResults.length === 0) return { toolCalls: ["widget", "gadget", "gizmo"].map(quoteCall) };
    return { text: WRONG_TOTALS[0] };
  }
  const line = /^(\d+) x (\w+)/.exec(user);
  if (line === null) return undefined;
  if (view.toolResults.length === 0) return { toolCalls: [quoteCall(line[2]!)] };
  const usd = (Number(line[1]) * unitPrice(view)).toFixed(2);
  return { text: script.bareLineTotals === true ? usd : `$${usd}` };
}

function purchaser(view: ModelRequestView, user: string, script: TeamScript): ReplyOptions | undefined {
  if (user.startsWith("Order ")) {
    if (view.toolResults.length === 0) {
      const args = { kit: "Kit K-9", totalUsd: script.orderTotal ?? 106.5 };
      return { toolCalls: [{ id: "call_order", name: "place_order", arguments: args }] };
    }
    const refused = view.toolResults[0]!.output.includes("Only a verified total");
    return { text: refused ? REFUSED_ANSWER : PLACED_ANSWER };
  }
  if (user === "What did we pay for kit K-9?") {
    return { text: view.system.includes("PO-1") ? LATER_ANSWER : NO_RECORD };
  }
  return undefined;
}

/** Answers every request of the example's run, on any vendor. Throws on a request it does not expect. */
export function purchasingTeam(script: TeamScript = {}): Responder {
  return (view): ReplyOptions => {
    const user = lastUserText(view);
    const reply = user.startsWith(SPLIT)
      ? { text: JSON.stringify(LINES.map((goal) => ({ goal }))) }
      : view.system.startsWith(BUYER)
        ? buyer(view, user, script)
        : view.system.startsWith(PURCHASER)
          ? purchaser(view, user, script)
          : undefined;
    if (reply === undefined) {
      throw new Error(`unexpected request: system=${JSON.stringify(view.system)} user=${JSON.stringify(user)}`);
    }
    return reply;
  };
}
