// Only required participants are checked by the orient gate; a bare endpoint becomes a required
// operator or owner; the memory steward sends the consolidation message; the initiator is the
// first operator; capabilities and maxParallelWorkItems are carried and not enforced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./roster.ts";

test("a missing required participant blocks orient; a missing optional one does not", async () => {
  const { missingWriter, missingSteward } = await main();
  assert.deepEqual(missingWriter.map((issue) => issue.message), [
    "Required participant agent:writer is not present in the interaction trace."
  ]);
  assert.deepEqual(missingSteward, []);
});

test("a bare endpoint is a required participant: a human is an operator, an agent an owner", async () => {
  const { plan } = await main();
  const lead = plan.participants.find((participant) => participant.endpoint.id === "agent:lead");
  assert.deepEqual([lead?.role, lead?.required], ["operator", true]);
  const steward = plan.participants.find((participant) => participant.endpoint.id === "agent:steward");
  assert.equal(steward?.required, undefined, "the full form is optional unless you say required");
  // The first operator or integrator starts the plan and sends every delegation.
  assert.equal(plan.initiator.id, "agent:lead");
});

test("the memory steward sends the consolidation message for learned memory", async () => {
  const { learned } = await main();
  const consolidation = learned.find((event) => event.message?.metadata?.phase === "consolidate");
  assert.equal(consolidation?.message?.from.id, "agent:steward");
  assert.deepEqual(consolidation?.message?.memoryRefs, ["memory:style-guide-2.4"]);
});

test("capabilities, maxParallelWorkItems and metadata are carried on the plan, not enforced", async () => {
  const { plan } = await main();
  const writer = plan.participants[0]!;
  assert.deepEqual(writer.capabilities, ["markdown"]);
  assert.equal(writer.maxParallelWorkItems, 1);
  assert.deepEqual(writer.metadata, { team: "docs" });
  // Two items are delegated to the writer at once, although it takes one at a time.
  assert.deepEqual(plan.tasks.map((task) => task.to.id), ["agent:writer", "agent:writer"]);
});
