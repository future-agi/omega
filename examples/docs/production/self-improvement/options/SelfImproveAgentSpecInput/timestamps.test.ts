// proposedAt and gateInput.at stamp the cycle and nothing else: omitted, they are the current time;
// the fingerprints never depend on them. The proposer's metadata lands on the proposal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { selfImproveAgentSpec } from "@omega/core";
import { main } from "./timestamps.ts";

test("stamped cycles are identical, and fingerprints ignore the stamps", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, reviewed } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "proposed 2026-09-25T06:00:00.000Z, gated 2026-09-25T06:05:00.000Z",
    "same timestamps, identical outcome: true",
    "next day, same fingerprint: true",
    'metadata {"ticket":"desk-118"}, same fingerprint: true'
  ]);
  assert.equal(first.improvedSpec?.tools?.at(-1), "search_faq_cache");
  assert.deepEqual(reviewed.metadata, { ticket: "desk-118" });
});

test("omitted, proposedAt and the gate's at are the current time", () => {
  const before = Date.now();
  const outcome = selfImproveAgentSpec({
    spec: { id: "b", name: "B", instructions: "x", model: "openai:gpt-4o-mini", tools: ["search_kb"] },
    signals: { toolFailures: { search_kb: 2 } },
    criteria: { toolFailureThreshold: 2, fallbackTools: { search_kb: "faq" } },
    gateInput: { baseline: { q1: { passed: false } }, candidate: { q1: { passed: true } } }
  });
  assert.ok(Date.parse(outcome.proposal.proposedAt) >= before - 1000);
  assert.ok(Date.parse(outcome.applied?.gate.at ?? "") >= before - 1000);
  assert.equal(outcome.proposal.metadata, undefined);
});
