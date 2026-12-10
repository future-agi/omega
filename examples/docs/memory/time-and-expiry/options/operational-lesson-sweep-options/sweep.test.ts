import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sweep.ts";

test("the sweep migrates distiller-stamped lessons only, under the fallback agent, and is idempotent", async (t) => {
  t.mock.method(console, "log", () => {});
  const { plan, result, lesson, again, records } = await main();
  assert.equal(plan.candidates.length, 2);
  assert.equal(plan.ambiguous.length, 1, "an AVOID: line with no provenance is left alone");
  assert.equal(plan.protectedHuman, 1);
  assert.equal(result.migrated, 2);
  assert.equal(result.distinctAfter, 1, "the two copies collapse into one lesson");
  assert.equal(lesson?.scope, "agent");
  assert.equal(lesson?.agentId, "support-agent", "fallbackAgentId is used when the record names no agent");
  assert.equal(lesson?.importance, 0.45);
  assert.equal(lesson?.metadata?.operationalLessonOccurrences, 2);
  assert.equal(lesson?.metadata?.expiresAt, "2026-10-09T00:00:00.000Z", "the TTL runs from now()");
  assert.equal(lesson?.metadata?.migratedAt, "2026-09-25T00:00:00.000Z");
  assert.equal(again.candidates.length, 0);
  assert.equal(records.filter((record) => record.scope === "workspace").length, 2, "human and ambiguous rows stay");
});
