// The shared memory plane: versioned writes, a refused stale CAS, durable reload; outsiders, missing
// tenants, a non-owner overwrite and durable promotion are refused.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileSharedMemoryPlanePersistence, InMemorySharedMemoryPlanePersistence, SharedMemoryPlaneError,
  createAgentSociety, createSharedMemoryPlane
} from "@omega/core";
import { main } from "./memory-plane.ts";

test("versions, a refused stale write and a durable reload", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { note, first, stale } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "bob recalls: staging DB is read-only on Fridays (v1 by alice)",
    "bob's update: v2",
    "alice's stale update: refused, now v2",
    "a new plane on the same files recalls: staging DB is read-only on Fridays after 14:00"
  ]);
  assert.equal(note.provenance.writerAgentId, "alice");
  assert.equal("conflict" in first, false);
  assert.deepEqual("conflict" in stale && [stale.reason, stale.expectedVersion], ["stale-version", 1]);
});

test("the plane refuses what its policy does not allow", async () => {
  const society = createAgentSociety({
    id: "ops-team", purpose: "p", members: [{ endpoint: { id: "alice", kind: "agent" }, role: "oncall" }]
  });
  const scopes = { shared: { read: true, write: true }, society: { read: true, write: true } };
  assert.throws(
    () => createSharedMemoryPlane({ society, policy: { societyId: "ops-team", scopes } }),
    (error: unknown) => error instanceof SharedMemoryPlaneError && error.code === "tenant_scope_required"
  );
  assert.throws(
    () => createSharedMemoryPlane({ society, policy: { societyId: "other", tenantId: "acme", scopes } }),
    /does not match society.id/
  );
  const plane = createSharedMemoryPlane({ society, policy: { societyId: "ops-team", tenantId: "acme", scopes } });
  assert.throws(() => plane.planeFor("mallory"), /mallory/);
  const context = { agentId: "alice", societyId: "ops-team", tenantId: "acme" };
  const written = await plane.appendShared({ content: "x" }, context);
  await assert.rejects(() => plane.ownerOverwrite(written.id, { content: "y" }, context), /restricted to the designated owner/);
  const outsider = await plane.retrieve("x", { agentId: "mallory", societyId: "ops-team", tenantId: "acme" });
  assert.deepEqual(outsider, [], "a non-member reads nothing");

  const durable = createSharedMemoryPlane({
    society, policy: { societyId: "ops-team", tenantId: "acme", scopes },
    persistence: new InMemorySharedMemoryPlanePersistence()
  });
  await assert.rejects(
    () => durable.promote("any", "shared", "society", context),
    (error: unknown) => error instanceof SharedMemoryPlaneError && error.code === "unsupported_persistent_operation"
  );
});

test("a corrupt durable snapshot quarantines the plane", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-plane-corrupt-"));
  const digest = createHash("sha256").update("acme").update("\0").update("ops-team").digest("hex");
  writeFileSync(join(dir, `${digest}.json`), "{ not json");
  const society = createAgentSociety({
    id: "ops-team", purpose: "p", members: [{ endpoint: { id: "alice", kind: "agent" }, role: "oncall" }]
  });
  const plane = createSharedMemoryPlane({
    society,
    policy: { societyId: "ops-team", tenantId: "acme", scopes: { shared: { read: true, write: true }, society: { read: true, write: true } } },
    persistence: new FileSharedMemoryPlanePersistence(dir)
  });
  const alice = plane.planeFor("alice");
  const code = (error: unknown) => (error as SharedMemoryPlaneError).code;
  await assert.rejects(() => alice.recall("x"), (error) => code(error) === "persistence_corrupt");
  assert.equal(plane.degradation?.code, "persistence_corrupt");
  await assert.rejects(() => alice.remember({ content: "y" }), (error) => code(error) === "plane_quarantined");
});
