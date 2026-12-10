// An authorize that returns { principal } on the fleet request handlers: keyless and model-free. Each printed line
// pins one outcome; the checks below show the plane's goalId and id bound the same way (its answer carries the stored
// id, the plane's client resolves it, and an id under another goal's prefix is refused), a disagreeing body writing
// nothing, the example's authorize unmoved by a polluted Object.prototype, and a token with whitespace around it or a
// character no HTTP header carries refused when the handler is created.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createCapabilityRegistryHttpHandler,
  createInMemoryCapabilityPlane,
  createInMemoryCapabilityRegistry,
  createModelPoolHttpHandler,
  createEvolutionaryModelPool
} from "@omega/core";
import { main } from "./remote-handlers-principal.ts";

export const EXPECTED = [
  "node-a as node-b: 403 forbidden: authorNode must be the caller's principal",
  "node-a as node-a, no id: 200, stored as node-a/cap-1",
  "node-b, no authorNode, a plain id: 200, stored as node-b/cap-1",
  "node-b, node-a's id: 403 forbidden: id starts with another principal's prefix: ids may contain '/' only under your own prefix 'node-b/'; use a plain id without '/'",
  "stored: node-a/cap-1 csv-parser by node-a, node-b/cap-1 json-repair by node-b",
  "ledger: with a key 200, without one 401"
];

test("each line shows what the principal changes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result, EXPECTED);
});

test("the authorize reads the header and the key as own entries, so a polluted Object.prototype names no principal", async (t) => {
  t.mock.method(console, "log", () => {});
  const proto = Object.prototype as unknown as Record<string, unknown>;
  proto["x-node-key"] = "key-node-a";
  try {
    assert.equal((await main()).at(-1), "ledger: with a key 200, without one 401");
  } finally {
    delete proto["x-node-key"];
  }
});

test("the plane publishes only for the principal's goalId, under its own id, answers with that id, and a disagreeing publish writes nothing", async () => {
  const plane = createInMemoryCapabilityPlane();
  const handler = createCapabilityPlaneHttpHandler(plane, { tenantId: "acme", authorize: () => ({ principal: "ingest", tenantId: "acme" }) });
  const capability = { id: "c-1", name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
  const publish = (goalId?: string, id = capability.id) =>
    handler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...capability, id, ...(goalId === undefined ? {} : { goalId }) } } });
  assert.deepEqual(await publish("billing"), { status: 403, body: { error: "forbidden: capability.goalId must be the caller's principal" } });
  const refusal = "forbidden: capability.id starts with another principal's prefix: ids may contain '/' only under your own prefix 'ingest/'; use a plain id without '/'";
  for (const id of ["billing/c-1", "tools/csv"]) assert.deepEqual(await publish(undefined, id), { status: 403, body: { error: refusal } });
  assert.deepEqual(plane.all(), []);
  assert.deepEqual(await publish(), { status: 200, body: { ok: true, id: "ingest/c-1" } });
  assert.deepEqual(plane.all().map((c) => `${c.id}:${c.goalId}`), ["ingest/c-1:ingest"]);
  assert.deepEqual((await plane.recall(8)).map((c) => c.id), ["ingest/c-1"]);
  // The plane's client resolves that canonical id from publish, and undefined for a publish the handler refused.
  const client = new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.local", fetch: capabilityPlaneHandlerToFetch(handler, "http://plane.local") });
  assert.deepEqual(await client.publish({ ...capability, id: "c-2", goalId: "ingest" }), { id: "ingest/c-2" });
  assert.equal(await client.publish({ ...capability, goalId: "billing" }), undefined);
});

test("without a principal, authorNode is whatever the body says, as before", async () => {
  const store = createInMemoryCapabilityRegistry();
  const handler = createCapabilityRegistryHttpHandler(store, { tenantId: "acme", authorize: () => ({ tenantId: "acme" }) });
  await handler({ method: "POST", path: "/capability/publish", body: { name: "t", kind: "tool", payload: "p", authorNode: "node-b" } });
  assert.deepEqual((await store.list()).map((c) => c.authorNode), ["node-b"]);
});

test("a token with whitespace around it, or a character no HTTP header carries, is refused when the handler is created", () => {
  assert.throws(
    () => createModelPoolHttpHandler(createEvolutionaryModelPool(["m"]), { token: "fleet-token\n" }),
    /^Error: createModelPoolHttpHandler: token must not start or end with whitespace/
  );
  assert.throws(
    () => createModelPoolHttpHandler(createEvolutionaryModelPool(["m"]), { token: "fleet\ntoken" }),
    /^Error: createModelPoolHttpHandler: token must hold only characters an HTTP header can carry/
  );
});
