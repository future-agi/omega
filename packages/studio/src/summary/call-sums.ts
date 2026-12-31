// Calls, tokens and money of several runs added up: one concern, pure. A conversation's totals and the totals of the agents that
// a run asked are sums of runs' own totals, never a second reading of events. Money is summed in whole picodollars (bigint), and
// the calls left unpriced keep their model and reason.

import {
  STUDIO_PICO_PER_USD,
  type StudioAskedTotals,
  type StudioCostTotals,
  type StudioModelTotals,
  type StudioRunTotals,
  type StudioTokenTotals,
} from "@omega/studio-protocol";

type Unpriced = StudioCostTotals["unpriced"][number];
type Usage = Pick<StudioRunTotals, "tokens" | "cost">;
type Calls = Usage & Pick<StudioRunTotals, "modelCalls" | "toolCalls">;

function sumUsage(parts: readonly Usage[]): {
  readonly tokens: StudioTokenTotals;
  readonly cost: StudioCostTotals;
} {
  const tokens = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
  const unpriced = new Map<string, Unpriced>();
  let pico: bigint | null = null;
  let pricedCalls = 0;
  for (const part of parts) {
    for (const key of Object.keys(tokens) as Array<keyof StudioTokenTotals>)
      tokens[key] += part.tokens[key];
    pricedCalls += part.cost.pricedCalls;
    if (part.cost.usd !== null && Number.isFinite(part.cost.usd))
      pico = (pico ?? 0n) + BigInt(Math.round(part.cost.usd * STUDIO_PICO_PER_USD));
    for (const row of part.cost.unpriced) {
      const key = JSON.stringify([row.model, row.reason]);
      const before = unpriced.get(key);
      unpriced.set(
        key,
        before === undefined
          ? row
          : {
              ...before,
              calls: before.calls + row.calls,
              pricedNow: before.pricedNow || row.pricedNow,
            },
      );
    }
  }
  return {
    tokens,
    cost: {
      usd: pico === null ? null : Number(pico) / STUDIO_PICO_PER_USD,
      pricedCalls,
      unpriced: [...unpriced.values()],
    },
  };
}

export function sumCalls(parts: readonly Calls[]): Calls {
  return {
    modelCalls: parts.reduce((sum, part) => sum + part.modelCalls, 0),
    toolCalls: parts.reduce((sum, part) => sum + part.toolCalls, 0),
    ...sumUsage(parts),
  };
}

/** The sum of asked agents' totals; undefined for none. */
export function sumAsked(parts: readonly StudioAskedTotals[]): StudioAskedTotals | undefined {
  if (parts.length === 0) return undefined;
  const shares = new Map<string, StudioModelTotals[]>();
  for (const share of parts.flatMap((part) => part.byModel))
    shares.set(share.model, [...(shares.get(share.model) ?? []), share]);
  return {
    runs: parts.reduce((sum, part) => sum + part.runs, 0),
    ...sumCalls(parts),
    byModel: [...shares].map(([model, each]) => ({
      model,
      calls: each.reduce((sum, share) => sum + share.calls, 0),
      ...sumUsage(each),
    })),
  };
}
