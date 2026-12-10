import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedModel, withReplay } from "@omega/core/testing";
import { main } from "./output-allowance.ts";

test("the hard-budget example sends its reserve and reports a capped answer", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const provider = scriptedModel({
    id: "output-allowance-fixture", billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
    turns: [{
      content: "Partial design",
      usage: { inputTokens: 100, outputTokens: 192, reasoningTokens: 8_000, totalTokens: 8_292 },
      raw: { finishReason: "MAX_TOKENS" }
    }]
  });
  const { result } = await withReplay([], () => main(provider));
  assert.equal(result.content, "Partial design");
  assert.deepEqual(result.outputTruncation, {
    reason: "output_limit", providerStopReason: "MAX_TOKENS"
  });
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0]!.maxOutputTokens, 8_192);
  assert.match(JSON.stringify(provider.requests[0]!.messages), /Explain the design/);
  assert.deepEqual(warnings, [["truncated: output limit", "MAX_TOKENS"]]);
});

test("a complete answer is not marked as truncated", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const provider = scriptedModel({
    id: "output-allowance-fixture", billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
    turns: ["Complete design."]
  });
  const { result } = await withReplay([], () => main(provider));
  assert.equal(result.content, "Complete design.");
  assert.equal(result.outputTruncation, undefined);
  assert.equal(provider.requests[0]!.maxOutputTokens, 8_192);
  assert.equal(warn.mock.callCount(), 0);
});
