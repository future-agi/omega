import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./subject.ts";

test("riskTier and blastRadius raise the verifier floor; references are stored as given", async (t) => {
  t.mock.method(console, "log", () => {});
  const { outcomes, subject, refusals } = await main();

  // The same medium-tier receipt promotes until the subject declares a higher risk.
  assert.deepEqual(outcomes, {
    "nothing declared": "promote []",
    "riskTier strong": 'reject ["risk_tier_floor_unmet"]',
    "blastRadius org": 'reject ["risk_tier_floor_unmet"]',
    "blastRadius process": "promote []"
  });

  // kind is trimmed, a blank ref is dropped, the description is trimmed.
  assert.equal(subject.kind, "memory");
  assert.equal(subject.id, "mev_terms");
  assert.equal("ref" in subject, false);
  assert.deepEqual(subject.blastRadius, { scope: "tenant", description: "Acme's invoices" });
  assert.equal(subject.riskTier, "medium");
  // The reference fields and metadata are carried unchanged.
  assert.equal(subject.processRef?.id, "proc-7");
  assert.equal(subject.processRef?.agentId, "billing-agent");
  assert.deepEqual(subject.artifactRefs?.map((ref) => ref.id), ["terms-2026.pdf"]);
  assert.deepEqual(subject.memoryScopeRefs?.map((ref) => ref.workspaceId), ["acme"]);
  assert.equal(subject.realtimeSessionRef?.id, "call-3");
  assert.deepEqual(subject.metadata, { ticket: "4417" });

  assert.deepEqual(refusals, {
    "riskTier high": "subject.riskTier must be one of: strong, medium, weak.",
    "blastRadius planet": "subject.blastRadius.scope must be one of: process, tenant, org, global.",
    "blank kind": "subject.kind is required."
  });
});
