// Cost and budgets, live: the smallest example's US-dollar cap on a real model. Every call is
// reserved before it is sent and settled at the usage the vendor reported; a cap smaller than one
// call's worst case is refused before anything is sent.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/cost-and-budgets/budget.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, OmegaSpendBudgetExceededError, runAgent, tool, type ModelProvider } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { mirrorGaps } from "../../_shared/mirror.ts";

const live = liveModel();
// Placeholder rates, as on the page: not any vendor's price.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };

/** The live provider, counting the calls that reach it. */
function counted(provider: ModelProvider): { provider: ModelProvider; calls: () => number } {
  let calls = 0;
  const proxy = new Proxy(provider, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "generate" || key === "stream") calls += 1;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
  });
  return { provider: proxy, calls: () => calls };
}

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

test("each real call is reserved, then settled at the vendor's usage", { skip: live.skip }, async () => {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Order support", instructions: "Call lookup_order, then answer in one sentence.", model: live.id!, tools: [lookupOrder] },
    "Where is order A-1042?",
    { providers: [live.provider!], spendBudget: { maxRunUsd: 0.01, priceTable: { [live.id!]: PRICE } }, trace }
  );
  liveLog(`model: ${live.label}`);
  const settled = trace.events.filter((event) => event.kind === "model.spend_budget.settled");
  for (const event of trace.events) {
    if (event.kind === "model.spend_budget.reserved") liveLog(`reserved: output cap ${event.data.maxOutputTokens}`);
    if (event.kind === "model.spend_budget.settled") liveLog(`settled:  charged $${Number(event.data.costUsd).toFixed(6)}`);
  }
  liveLog(`usage: ${JSON.stringify(result.usage)}`);
  assert.ok(settled.length >= 1);
  assert.ok((result.usage?.inputTokens ?? 0) > 0);
  assert.ok((result.usage?.costUsd ?? 0) > 0 && (result.usage?.costUsd ?? 1) < 0.01);
});

test("a cap below one call's worst case is refused, and nothing reaches the model", { skip: live.skip }, async () => {
  const { provider, calls } = counted(live.provider!);
  const error = await runAgent(
    { name: "Order support", instructions: "Answer in one sentence.", model: live.id! },
    "Where is order A-1042?",
    { providers: [provider], spendBudget: { maxRunUsd: 0.000001, priceTable: { [live.id!]: PRICE } } }
  ).then(() => undefined, (caught: unknown) => caught);
  liveLog(`refused: ${error instanceof OmegaSpendBudgetExceededError ? `${error.dimension} limit ${error.limit}, projected ${error.projected}` : String(error)}; calls sent: ${calls()}`);
  assert.ok(error instanceof OmegaSpendBudgetExceededError);
  assert.equal(error.dimension, "usd");
  assert.equal(calls(), 0);
});

// MIRROR-CHECK: the fragments this file copies from the page example. Keyless, so CI runs it. The second test, the refused cap,
// is the live test's own and has no page counterpart.
test("the live copy still matches the page's budgeted run", () => {
  const gaps = mirrorGaps(new URL("./budgeted-run.ts", import.meta.url), new URL(import.meta.url), [
    'const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };',
    'name: "lookup_order"',
    'description: "Look up an order by its id."',
    'inputSchema: { orderId: "string" }',
    'execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })',
    'name: "Order support"',
    'instructions: "Call lookup_order, then answer in one sentence."',
    '"Where is order A-1042?"',
    'maxRunUsd: 0.01',
    'reserved: output cap ${event.data.maxOutputTokens}',
    'settled:  charged $${Number(event.data.costUsd).toFixed(6)}',
    'usage: ${JSON.stringify(result.usage)}'
  ]);
  assert.deepEqual(gaps, [], "update this live test to match the page example");
});
