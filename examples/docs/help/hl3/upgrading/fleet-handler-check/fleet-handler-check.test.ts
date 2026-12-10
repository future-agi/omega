// The upgrade pair for the fleet handlers' caller check: the model pool, capability plane, capability registry
// and ledger handlers refuse to start without one. before.ts is code written for the old default, which answered
// every caller and ignored the token its clients sent; after.ts checks that token. The upgrading page shows the diff.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRemoteModelPool,
  capabilityRequestAuthorized,
  createCapabilityPlaneHttpHandler,
  createCapabilityRegistryHttpHandler,
  createEvolutionaryModelPool,
  createInMemoryCapabilityPlane,
  createInMemoryCapabilityRegistry,
  createLedgerHttpHandler,
  createModelPoolHttpHandler,
  createSelfImprovementLedger,
  modelPoolHandlerToFetch,
  remoteBearerGuard
} from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts: the handler refuses to start without a caller check", async () => {
  await assert.rejects(before(), /createModelPoolHttpHandler: refusing to start without a caller check/);
});

test("after.ts: with the token its clients send, the handler answers them, and only them", async () => {
  assert.equal(await after(), 2);
  const fetch = modelPoolHandlerToFetch(
    createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a", "model-b"]), { token: "worker-7", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }),
    "http://models.internal"
  );
  const stranger = new OmegaRemoteModelPool({ baseUrl: "http://models.internal", fetch });
  assert.deepEqual(await stranger.models(), []);
});

test("the plane, the registry and the ledger refuse to start the same way", () => {
  assert.throws(() => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane()), /refusing to start without a caller check/);
  assert.throws(() => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry()), /refusing to start without a caller check/);
  assert.throws(() => createLedgerHttpHandler(createSelfImprovementLedger()), /refusing to start without a caller check/);
});

test("a local development server can still answer anyone, only with the loud opt-in", async () => {
  const open = createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), { dangerouslyAllowUnauthenticated: true });
  const reply = await open({ method: "POST", path: "/model/list" });
  assert.deepEqual(reply, { status: 200, body: ["model-a"] });
});

test("authorize on the plane and the registry admits only on true; a throw answers 401", async () => {
  const yes = createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { tenantId: "acme", authorize: () => "yes" as unknown as boolean });
  assert.equal((await yes({ method: "POST", path: "/capability-plane/recall" })).status, 401);
  const failing = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), {
    tenantId: "acme",
    authorize: () => { throw new Error("directory down"); }
  });
  assert.deepEqual(await failing({ method: "POST", path: "/capability/list" }), { status: 401, body: { error: "unauthorized" } });
});

test("a token with whitespace around it throws when the handler is created; pass it exactly as clients send it", () => {
  for (const token of ["worker-7\n", " worker-7"]) {
    assert.throws(
      () => createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), { token, tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }),
      /createModelPoolHttpHandler: token must not start or end with whitespace/
    );
  }
  assert.throws(
    () => createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), { token: "worker\n7", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }),
    /createModelPoolHttpHandler: token must hold only characters an HTTP header can carry/
  );
  assert.equal(typeof createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), { token: "worker-7", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }), "function");
});

test("the ledger and the model pool run an authorize from an options object shared with the plane and the registry", async () => {
  const shared = {
    token: "worker-7",
    tenantId: "acme",
    authorize: (req: { path: string }) => (req.path.endsWith("/rankings") || req.path.endsWith("/summary")) && { tenantId: "acme" }
  };
  const headers = { authorization: "Bearer worker-7" };
  const pool = createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), shared);
  assert.equal((await pool({ method: "POST", path: "/model/rankings", headers })).status, 200);
  assert.equal((await pool({ method: "POST", path: "/model/record", body: { id: "model-a", score: 1 }, headers })).status, 401);
  const ledger = createLedgerHttpHandler(createSelfImprovementLedger(), shared);
  assert.equal((await ledger({ method: "POST", path: "/ledger/record", body: {}, headers })).status, 401);
  assert.equal(createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), shared).length, 1);
});

test("remoteBearerGuard refuses the same tokens and options with an authorize; capabilityRequestAuthorized runs both", async () => {
  assert.throws(() => remoteBearerGuard({ token: "worker-7\n" }, "my-handler"), /^Error: my-handler: token must not start or end with whitespace/);
  assert.throws(() => remoteBearerGuard({ token: "worker\n7" }, "my-handler"), /^Error: my-handler: token must hold only characters an HTTP header can carry/);
  const options = { token: "worker-7", authorize: (req: { path: string }) => req.path === "/status" };
  assert.throws(() => remoteBearerGuard(options, "my-handler"), /^Error: my-handler: remoteBearerGuard checks the bearer token only and cannot run authorize/);
  const headers = { authorization: "Bearer worker-7" };
  assert.equal(await capabilityRequestAuthorized({ method: "POST", path: "/status", headers }, options), true);
  assert.equal(await capabilityRequestAuthorized({ method: "POST", path: "/write", headers }, options), false);
  assert.equal(await capabilityRequestAuthorized({ method: "POST", path: "/status" }, options), false);
});
