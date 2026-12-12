// maxUnreservedTaskTokens counts reported usage after each response, including usage the task spent
// before it resumed; a USD budget needs a price for the route (modelPriceTable); routing adds a
// receipt only when the spec declares a modelRoute, and refuses a mismatch or a fallback route.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./spend-no-key.ts";
import "./spend.ts";

test("the fuse, the price table and the route receipt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.deepEqual(result, [
    "maxUnreservedTaskTokens 100 failed: Managed unreserved model usage reached 120 task tokens, exceeding the 100-token observed safety fuse.",
    "budget, no price            failed: Paid model provider mistral:mistral-large-latest has no valid positive price-table entry; managed route refused before dispatch.",
    "budget, modelPriceTable     completed: 120 tokens, $0.000027",
    "modelRoute, routing         completed: 120 tokens, $0.000027; route receipt openai/gpt-4o-mini"
  ]);
});

const MODEL = "openai:gpt-4o-mini";
const price = { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 };
const perTask = { maxTokens: 20_000, maxCostUsd: 0.05, maxWallMs: 60_000 };
const routing = { backend: "openai-responses", provider: "openai", model: "gpt-4o-mini", providerId: MODEL, priceTable: { [MODEL]: price } };
const ports = { reserveModelSpend: async () => "created", settleModelSpend: async () => "created" };

async function drive(spec: Record<string, unknown>, options: Partial<AgentLoopExecutorOptions>, replies = 1, spent = 0) {
  const made = await managedTaskContext("Hello", spec, ports, new Date().toISOString());
  const ctx = { ...made, task: { ...made.task, spend: { costUsd: 0, tokens: spent } } };
  try {
    const executor = () => createAgentLoopExecutor({ provider: createProviderFromModel(MODEL), buildTools: () => [], ...options });
    const exchanges = Array.from({ length: replies }, () => replyExchange(MODELS.openai, { text: "Hi." }));
    const { result: outcome } = await withReplay({ exchanges }, () => executor().executeTask(ctx));
    assert.notEqual(outcome.kind, "awaiting_approval");
    return (outcome as Extract<typeof outcome, { result: unknown }>).result;
  } finally {
    await rm(made.workspace.rootDir, { recursive: true, force: true });
  }
}

test("maxUnreservedTaskTokens resumes from the tokens the task already spent", async () => {
  const result = await drive({}, { maxUnreservedTaskTokens: 100 }, 0, 100);
  assert.equal(result.failureReason, "Managed unreserved model usage exhausted the 100-token observed safety fuse.");
});

test("routing is ignored without a modelRoute, and refused on a mismatch or with fallbacks", async () => {
  const unrouted = await drive({ budget: { perTask } }, { modelPriceTable: { [MODEL]: price }, routing });
  assert.equal(unrouted.status, "completed");
  assert.equal(unrouted.modelRoutingReceipt, undefined);

  const mismatch = await drive({ budget: { perTask }, metadata: { modelRoute: "gpt-4o" } }, { modelPriceTable: { [MODEL]: price }, routing }, 0);
  assert.equal(mismatch.failureReason, "Authored managed model route does not match the daemon's effective model route.");

  const withFallback = await drive(
    { budget: { perTask }, metadata: { modelRoute: "gpt-4o-mini" } },
    { modelPriceTable: { [MODEL]: price }, routing, fallbackProviders: [createProviderFromModel("anthropic:claude-sonnet-4-6")] },
    0
  );
  assert.match(withFallback.failureReason ?? "", /refuses canary or fallback provider paths/);
});

test("routing needs all three perTask limits", async () => {
  const result = await drive(
    { budget: { perTask: { maxCostUsd: 0.05 } }, metadata: { modelRoute: "gpt-4o-mini" } },
    { modelPriceTable: { [MODEL]: price }, routing },
    0
  );
  assert.equal(result.failureReason, "Managed model routing requires positive perTask.maxTokens, perTask.maxCostUsd, and perTask.maxWallMs.");
});
