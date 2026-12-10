// SharedMemoryPlaneOptions: the owner, the resolver, the promotion gate, the clock and the ids. The
// second test pins a gap: after a promotion into the society scope, an operation that does not
// commit (a refused compare-and-set) throws persistence_corrupt instead of returning its refusal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SharedMemoryPlaneError, createAgentSociety, createSharedMemoryPlane } from "@omega/core";
import { main } from "./memory-plane-options.ts";

test("ownerAgentId, conflictPolicy, promotionGate, clock and idGen", async () => {
  const result = await main();
  assert.deepEqual(result.ids, ["smp-1", "smp_private-2"], "idGen names shared and private records");
  assert.deepEqual(result.clocks, [100, 102], "clock stamps each write's logical clock");
  assert.equal(result.merged, "deploys pause at 16:00 (merged over v1 by bot)", "the resolver ran on the CAS");
  assert.equal(result.mergedVersion, 2);
  assert.deepEqual(result.overwrite, { version: 3, writerAgentId: "lead", logicalClock: 102 });
  assert.match(result.botOverwrite, /restricted to the desig/, "only the owner may overwrite");
  assert.equal(result.promoted, true, "the gate endorsed the runbook note");
  assert.equal(result.held, "only runbook notes are promoted");
});

test("after a promotion, a refused compare-and-set throws instead of returning a conflict", async () => {
  const society = createAgentSociety({ id: "s", purpose: "p", members: [{ endpoint: { id: "a", kind: "agent" }, role: "r" }] });
  const scopes = {
    private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true }
  };
  const context = { agentId: "a", societyId: "s", tenantId: "t" };
  const plane = createSharedMemoryPlane({
    society, policy: { societyId: "s", tenantId: "t", scopes }, promotionGate: () => ({ endorse: true })
  });
  const shared = await plane.appendShared({ content: "v1" }, context);
  const before = await plane.casReplace(shared.id, 99, { content: "stale" }, context);
  assert.equal("conflict" in before && before.conflict, true, "before any promotion: a conflict result");
  const note = await plane.planeFor("a").rememberPrivate({ content: "runbook" });
  assert.equal((await plane.planeFor("a").propose(note.id)).promoted, true);
  await assert.rejects(
    () => plane.casReplace(shared.id, 99, { content: "stale" }, context),
    (error: unknown) => error instanceof SharedMemoryPlaneError && error.code === "persistence_corrupt"
  );
  assert.equal(plane.degradation, undefined, "the plane is not quarantined; later writes still work");
});
