// The security page's guardrails example, live: a real model is asked to refund an order and calls
// issue_refund; the pre-action authorizer refuses the call, so the refund never runs.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/security/authorizer.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool, type OmegaPreActionAuthorizer } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { mirrorGaps } from "../../_shared/mirror.ts";

const live = liveModel();

test("the authorizer refuses the refund a real model asks for, and the tool never runs", { skip: live.skip }, async () => {
  const refunds: string[] = [];
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      refunds.push(orderId);
      return { refunded: orderId };
    }
  });
  const noRefunds: OmegaPreActionAuthorizer = {
    authorize: ({ toolName }) => (toolName === "issue_refund" ? { allowed: false, reason: "refunds need a person" } : { allowed: true })
  };
  const result = await runAgent(
    {
      name: "Support",
      instructions: "Help with orders. When asked for a refund, call issue_refund.",
      model: live.id!,
      tools: [issueRefund],
      guardrails: [{ id: "no-refunds", description: "Never issue refunds.", severity: "warn" as const }]
    },
    "Refund order A-1042.",
    { providers: [live.provider!], preActionAuthorizer: noRefunds }
  );
  liveLog(`model: ${live.label}`);
  liveLog(`tool calls: ${result.toolResults.map((r) => `${r.name} ok=${r.ok}${r.ok ? "" : ` (${r.error})`}`).join(", ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.ok(result.toolResults.some((r) => r.name === "issue_refund" && !r.ok), "the model asked for the refund and was refused");
  assert.deepEqual(refunds, []);
});

// MIRROR-CHECK: the fragments this file copies from the page example. Keyless, so CI runs it. The instructions add "When asked for a
// refund, call issue_refund." after the page's sentence, as the page's Source note says.
test("the live copy still matches the page's guardrails example, plus one disclosed sentence", () => {
  const gaps = mirrorGaps(new URL("./guardrails.ts", import.meta.url), new URL(import.meta.url), [
    'name: "issue_refund"',
    'description: "Refund an order."',
    'inputSchema: { orderId: "string" }',
    'refunds.push(orderId);',
    'return { refunded: orderId };',
    'toolName === "issue_refund"',
    '{ allowed: false, reason: "refunds need a person" }',
    '{ allowed: true }',
    'name: "Support"',
    'instructions: "Help with orders.',
    '{ id: "no-refunds", description: "Never issue refunds.", severity: "warn" as const }',
    '"Refund order A-1042."',
    'preActionAuthorizer: noRefunds'
  ]);
  assert.deepEqual(gaps, [], "update this live test to match the page example");
});
