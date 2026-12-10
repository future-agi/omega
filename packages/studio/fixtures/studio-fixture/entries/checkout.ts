// Omega Studio fixture entry `checkout` (one file per entry in the Studio fixture project).
//
//   input -> charge (tool step calling `charge_card`, retried once: at most 2 attempts) -> final
//
// Its manifest entry declares a rich `inputSchema` (a nested object, an array of objects, an enum, a number,
// booleans and strings), so the Studio page builds a typed form for it. `charge_card` is a fixture: it never
// moves money and never leaves the machine. It is deterministic and fails on purpose when the input says
// `declineCard: true` (on every attempt), so one run of this entry succeeds and another fails with a known
// error, attempt count and input. There is no model in this entry.
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";

export const DECLINED = "Card declined by the fixture bank (declineCard is true).";
export const MAX_ATTEMPTS = 2;

interface CheckoutArgs {
  readonly customer?: { readonly name?: string };
  readonly items?: ReadonlyArray<{ readonly sku?: string; readonly qty?: number }>;
  readonly declineCard?: boolean;
}

/** Deterministic: declines when asked to, otherwise charges one line per item. */
export const chargeCard = tool({
  name: "charge_card",
  description: "Charge the customer's card for the order (a fixture: no money moves).",
  inputSchema: { type: "object", additionalProperties: true },
  execute: async (args: CheckoutArgs) => {
    if (args.declineCard === true) throw new Error(DECLINED);
    const lines = (args.items ?? []).map((item) => ({ sku: item.sku ?? "", qty: item.qty ?? 0 }));
    return { charged: true, customer: args.customer?.name ?? "", lines };
  }
});

export const workflow = defineWorkflow({
  id: "checkout",
  name: "Checkout",
  steps: [
    inputStep("input"),
    toolStep("charge", chargeCard, { retry: { maxAttempts: MAX_ATTEMPTS } }),
    outputStep("final")
  ]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
