// Self-improvement, live: the smallest example's two billing runs on a real model. The signals come
// from the real trace: the model calls search_kb, the tool fails, and two failures propose the
// fallback tool, which the gate promotes on the held-out results.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/self-improvement/improve-from-trace.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, deriveAgentSpecModificationSignalsFromTrace, runAgent, selfImproveAgentSpec, tool, type AgentSpec } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { mirrorGaps } from "../../_shared/mirror.ts";

const live = liveModel();
const PASS = { passed: true };
const FAIL = { passed: false };

test("a real model's failed tool calls become signals, and the gate promotes the fallback", { skip: live.skip }, async () => {
  const searchKb = tool({
    name: "search_kb",
    description: "Look up a help-center article by topic.",
    inputSchema: { topic: "string" },
    execute: () => {
      throw new Error("knowledge base timed out");
    }
  });
  const spec: AgentSpec = {
    id: "billing-bot",
    name: "Billing bot",
    instructions: "Answer billing questions from the knowledge base. Always call search_kb first.",
    model: live.id!,
    tools: ["search_kb"]
  };
  const trace = new InMemoryTraceSink();
  for (const question of ["Can I get a refund?", "How do I cancel?"]) {
    await runAgent({ spec, tools: [searchKb] }, question, { trace, providers: [live.provider!] });
  }
  const signals = deriveAgentSpecModificationSignalsFromTrace(trace.events);
  const outcome = selfImproveAgentSpec({
    spec,
    signals,
    criteria: { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } },
    gateInput: {
      baseline: { refund: FAIL, cancel: FAIL, reset: PASS },
      candidate: { refund: PASS, cancel: PASS, reset: PASS }
    }
  });
  liveLog(`model: ${live.label}`);
  liveLog(`signals: ${JSON.stringify(signals)}`);
  liveLog(`proposal: ${outcome.proposal.changes.map((c) => `${c.kind} on ${c.field}`).join(", ")}`);
  liveLog(`decision: ${outcome.applied?.decision}, tools ${outcome.improvedSpec?.tools?.join(" + ")}`);
  assert.ok((signals.toolFailures?.search_kb ?? 0) >= 2);
  assert.equal(outcome.applied?.decision, "promote");
  assert.deepEqual(outcome.improvedSpec?.tools, ["search_kb", "search_faq_cache"]);
});

// MIRROR-CHECK: the fragments this file copies from the page example. Keyless, so CI runs it. The instructions add "Always call
// search_kb first." after the page's sentence, as the page's Source note says.
test("the live copy still matches the page's example, plus one disclosed sentence", () => {
  const gaps = mirrorGaps(new URL("./improve-from-trace.ts", import.meta.url), new URL(import.meta.url), [
    'name: "search_kb"',
    'description: "Look up a help-center article by topic."',
    'inputSchema: { topic: "string" }',
    'throw new Error("knowledge base timed out");',
    'const PASS = { passed: true };',
    'const FAIL = { passed: false };',
    'id: "billing-bot"',
    'name: "Billing bot"',
    'instructions: "Answer billing questions from the knowledge base.',
    'tools: ["search_kb"]',
    '["Can I get a refund?", "How do I cancel?"]',
    'runAgent({ spec, tools: [searchKb] }, question, { trace',
    'deriveAgentSpecModificationSignalsFromTrace(trace.events)',
    'criteria: { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } }',
    'baseline: { refund: FAIL, cancel: FAIL, reset: PASS }',
    'candidate: { refund: PASS, cancel: PASS, reset: PASS }'
  ]);
  assert.deepEqual(gaps, [], "update this live test to match the page example");
});
