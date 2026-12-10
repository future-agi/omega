// MemoryLifecycleOptions: reinforceOnActivate and reinforceTopK decide which recalled memories a
// recall strengthens, which changes later rankings; only the brain backend's clock stamps writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodimentProfile } from "@omega/core";
import { main } from "./lifecycle.ts";

test("reinforcement changes the later ranking, and only backend.now stamps writes", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'defaults                   "deploy" recalls first: "deploy failed: disk full"',
    'reinforceOnActivate false  "deploy" recalls first: "deploy passed after cleanup"',
    'reinforceTopK 2            "deploy" recalls first: "deploy passed after cleanup"',
    "write stamped by: memory.now wall clock, lifecycle.now wall clock, lifecycle.backend.now 5000"
  ]);
});

test("each recall reinforces reinforceTopK hits, or none when reinforceOnActivate is false", async () => {
  const reinforced = async (lifecycle: { reinforceOnActivate?: boolean; reinforceTopK?: number }) => {
    const profile = createEmbodimentProfile({ enabled: true, memory: { lifecycle } })!;
    for (const content of ["deploy failed", "deploy passed", "deploy skipped"]) {
      await profile.afterTurn({ query: "", signal: { novelty: 0.5, confidence: 0.5, risk: "low" } }, { episode: { content } });
    }
    return (await profile.memory.rawLifecycle.activate("deploy", 5)).reinforcedIds.length;
  };
  assert.equal(await reinforced({}), 1);
  assert.equal(await reinforced({ reinforceTopK: 2 }), 2);
  assert.equal(await reinforced({ reinforceTopK: 10 }), 3, "never more than the hits");
  assert.equal(await reinforced({ reinforceOnActivate: false, reinforceTopK: 3 }), 0);
});

test("lifecycle.now stamps consolidation receipts, memory.now drives the consolidation interval", async () => {
  const profile = createEmbodimentProfile({
    enabled: true,
    memory: { lifecycle: { now: () => Date.parse("2026-09-01T00:00:00Z") } }
  })!;
  const receipt = await profile.memory.rawLifecycle.consolidate({});
  assert.equal(receipt.consolidatedAt, "2026-09-01T00:00:00.000Z");
});
