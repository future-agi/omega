// What each AttributeRunInput field does to the attribution.
import assert from "node:assert/strict";
import { test } from "node:test";
import { attributeRun, type RunOutput } from "@omega/core";
import { main } from "./attribute.ts";

test("each kind of evidence becomes a ranked candidate with a rollback reference", async () => {
  const { bad, attribution } = await main();
  // output: the run and trace ids come from it.
  assert.deepEqual([attribution.runId, attribution.traceId], [bad.id, bad.traceId]);
  assert.equal(attribution.attributedAt, "2026-09-25T06:00:00.000Z");
  assert.deepEqual(attribution.metadata, { ticket: "SUP-88" });
  const byKind = Object.fromEntries(attribution.candidates.map((c) => [c.kind, c]));
  // The recalled record: its retrieval score, plus 0.15 because the output lists it as recalled.
  const recalled = bad.memoriesRecalled?.[0];
  assert.ok(recalled !== undefined);
  assert.equal(byKind["memory_block"]?.artifactId, recalled.id);
  assert.deepEqual(byKind["memory_block"]?.rollbackRef, { opKind: "restore_memory", targetId: recalled.id, secondaryRef: "session" });
  // An adapter that returned an error scores 0.85; a default route 0.30.
  assert.equal(byKind["skill_adapter"]?.score, 0.85);
  assert.deepEqual(byKind["skill_adapter"]?.rollbackRef, { opKind: "retire_adapter", targetId: "geo-lookup", secondaryRef: "3" });
  assert.equal(byKind["route_decision"]?.score, 0.3);
  assert.deepEqual(byKind["route_decision"]?.rollbackRef, { opKind: "revert_route", targetId: "cheap-route", secondaryRef: "large" });
  // Highest score first.
  const scores = attribution.candidates.map((c) => c.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
});

test("traceEvents alone produce no candidates, and attributedAt defaults to the epoch", async () => {
  const { bare } = await main();
  assert.deepEqual(bare.candidates, []);
  assert.equal(bare.attributedAt, "1970-01-01T00:00:00.000Z");
  assert.match(bare.summary, /^no candidates/);
});

test("the same input gives the same fingerprint; the output's recall list raises a memory score", () => {
  const output = { id: "run-1", traceId: "trace-1", memoriesRecalled: [{ id: "mem-1" }] } as unknown as RunOutput;
  const read = { eventId: "e1", memoryBlockId: "mem-1", scope: "user", retrievalScore: 0.5 };
  const boosted = attributeRun({ output, memoryReads: [read] });
  const plain = attributeRun({ output: { ...output, memoriesRecalled: [] }, memoryReads: [read] });
  assert.equal(boosted.candidates[0]?.score, 0.65);
  assert.equal(plain.candidates[0]?.score, 0.5);
  assert.equal(attributeRun({ output, memoryReads: [read] }).fingerprint, boosted.fingerprint);
  // A non-default route scores 0.75.
  const route = { eventId: "e2", routeId: "r", selectedModel: "a", priorModelRef: "b", nonDefault: true };
  assert.equal(attributeRun({ output, routeDecisions: [route] }).candidates[0]?.score, 0.75);
  // An adapter that did not fail scores 0.40.
  assert.equal(attributeRun({ output, skillAdapterUses: [{ eventId: "e3", name: "x" }] }).candidates[0]?.score, 0.4);
});
