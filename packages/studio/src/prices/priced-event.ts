// Pricing a model call as Studio records it: one concern, pure. Every event of a run passes through here before it is
// recorded or streamed (run-execution.ts); a `studio.model.called` event gets its `costUsd` from the price table in
// effect now: the tokens the call reported × its model's price (protocol prices.ts), with the two rates it used, or
// null (and no rates) when the model has no price or the call reported no counts. Every other event, and a call that already carries a cost, passes unchanged.
// A call whose model runs on this machine and bills no provider (a function model; the worker marks it,
// local-model.ts) is priced only from a price you set for it: with none it stays unpriced (no-price) like any other
// model, so no total counts it as priced at $0. The mark is taken off here, whatever happens, so nothing after this sees it.
// The tier that served the call (another mark of the worker, service-tier.ts) and its own input tokens choose a built-in
// price's rates; it is taken off here too.
// So the recorded event, the stream, the Calls list and the run's totals all say the same cost for the call.

import type { AgentWorkflowStreamEvent } from "@omega/core";
import { STUDIO_MODEL_CALL_EVENT_KIND, studioCallCostUsd, type StudioModelCall, type StudioPriceRates } from "@omega/studio-protocol";
import { takeRunsOnThisMachine } from "./local-model.js";
import type { StudioPriceLookup } from "./price-book.js";
import { takeServedTier } from "./service-tier.js";

export function pricedCallEvent(event: AgentWorkflowStreamEvent, prices: StudioPriceLookup | undefined): AgentWorkflowStreamEvent {
  if ((event.kind as string) !== STUDIO_MODEL_CALL_EVENT_KIND) return event;
  const metadata = event.metadata as Record<string, unknown> | undefined;
  const given = metadata?.modelCall as StudioModelCall | undefined;
  if (given === undefined || given === null || typeof given !== "object") return event;
  const { call: tiered, runsHere } = takeRunsOnThisMachine(given);
  const { call, serviceTier } = takeServedTier(tiered);
  const recorded = (modelCall: StudioModelCall) =>
    ({ ...event, metadata: { ...metadata, modelCall } }) as unknown as AgentWorkflowStreamEvent;
  // As it came, without the marks.
  const unpriced = call !== given ? recorded(call) : event;
  if (prices === undefined || call.costUsd !== null || typeof call.model !== "string") return unpriced;
  let costUsd: number | null;
  let rates: StudioPriceRates | undefined;
  try {
    const price = prices.priceOf(call.model, { serviceTier, inputTokens: call.usage?.inputTokens ?? undefined });
    // No price for the model when the call is recorded: the call stays unpriced, wherever the model runs.
    if (price === undefined) return unpriced;
    costUsd = studioCallCostUsd(call.usage ?? null, price);
    rates = { inputPerMillionUsd: price.inputPerMillionUsd, outputPerMillionUsd: price.outputPerMillionUsd };
  } catch { return unpriced; } // A price table that cannot be read never fails a run: the call stays unpriced.
  if (costUsd === null) return unpriced;
  // The rates go with the cost, so the page shows what the cost was worked out from, as it was then.
  return recorded({ ...call, costUsd, price: rates });
}
