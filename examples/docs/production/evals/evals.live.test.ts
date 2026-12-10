// The evals page, live: the smallest example's suite, with the agent on a real model instead of
// recorded replies. Each case is one fresh run, scored by the tool.called judge and the case's own
// expectedOutputContains.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/evals/evals.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, tool } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { mirrorGaps } from "../../_shared/mirror.ts";

const live = liveModel();

test("a real model passes both cases, and the judge sees each lookup", { skip: live.skip }, async () => {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order's status by its id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: orderId === "A-100" ? "shipped" : "processing" })
  });
  const app = createOmega({
    providers: [live.provider!],
    agents: [agent({ name: "Order desk", instructions: "Look the order up with lookup_order before you answer.", model: live.id!, tools: [lookupOrder] })]
  });
  const result = await app.evaluate({
    name: "Order desk",
    judges: [{ id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } }],
    cases: [
      { id: "shipped", input: "Where is order A-100?", expectedOutputContains: "shipped" },
      { id: "processing", input: "Where is order B-200?", expectedOutputContains: "processing" }
    ]
  });
  liveLog(`model: ${live.label}`);
  for (const item of result.caseResults) {
    const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    liveLog(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  score ${item.score.toFixed(2)}${failed.length > 0 ? `  failed: ${failed.join(", ")}` : ""}`);
  }
  liveLog(`${result.id}: ${result.passedCases}/${result.caseResults.length} cases passed`);
  assert.equal(result.passedCases, 2);
});

test("a case the real model cannot pass fails with the judge that caught it", { skip: live.skip }, async () => {
  const app = createOmega({
    providers: [live.provider!],
    agents: [agent({ name: "No tools", instructions: "Answer in one short sentence.", model: live.id! })]
  });
  const result = await app.evaluate({
    name: "Order desk without its tool",
    judges: [{ id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } }],
    cases: [{ id: "shipped", input: "Where is order A-100?" }]
  });
  const item = result.caseResults[0]!;
  const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
  liveLog(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  failed: ${failed.join(", ")}`);
  assert.equal(item.passed, false);
  assert.deepEqual(failed, ["looked-up"]);
});

// MIRROR-CHECK: the fragments this file copies from the page example. Keyless, so CI runs it. The second test, an agent with no
// tool, is the live test's own and has no page counterpart.
test("the live copy still matches the page's smallest example", () => {
  const gaps = mirrorGaps(new URL("./smallest-example.ts", import.meta.url), new URL(import.meta.url), [
    'name: "lookup_order"',
    `description: "Look up an order's status by its id."`,
    'inputSchema: { orderId: "string" }',
    'annotations: { readOnly: true }',
    'execute: ({ orderId }: { orderId: string }) => ({ orderId, status: orderId === "A-100" ? "shipped" : "processing" })',
    'name: "Order desk"',
    'instructions: "Look the order up with lookup_order before you answer."',
    '{ id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } }',
    '{ id: "shipped", input: "Where is order A-100?", expectedOutputContains: "shipped" }',
    '{ id: "processing", input: "Where is order B-200?", expectedOutputContains: "processing" }'
  ]);
  assert.deepEqual(gaps, [], "update this live test to match the page example");
});
