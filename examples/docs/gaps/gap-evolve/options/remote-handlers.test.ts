// Caller checks of the fleet request handlers: keyless and model-free; each printed line pins what one
// option changes, and the checks below show the same over the clients and every handler.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaRemoteLedger,
  createCapabilityPlaneHttpHandler,
  createCapabilityRegistryHttpHandler,
  createEvolutionaryModelPool,
  createInMemoryCapabilityPlane,
  createInMemoryCapabilityRegistry,
  createLedgerHttpHandler,
  createModelPoolHttpHandler,
  createSelfImprovementLedger,
  ledgerHandlerToFetch
} from "@omega/core";
import { main } from "./remote-handlers.ts";

export const EXPECTED = [
  "no check: createLedgerHttpHandler: refusing to start without a caller check",
  "token: with it 200, without it 401",
  "authorize: list 200, publish 401",
  "basePath: /registry/capability/list 200, /capability/list 404",
  "dangerouslyAllowUnauthenticated: a caller with no token gets 200"
];

test("each line shows what one option changes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result, EXPECTED);
});

test("all four handlers refuse to start without a caller check, and name the local development opt-in", () => {
  const makers: Array<[string, () => unknown]> = [
    ["createModelPoolHttpHandler", () => createModelPoolHttpHandler(createEvolutionaryModelPool(["m"]))],
    ["createCapabilityPlaneHttpHandler", () => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane())],
    ["createCapabilityRegistryHttpHandler", () => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry())],
    ["createLedgerHttpHandler", () => createLedgerHttpHandler(createSelfImprovementLedger())]
  ];
  for (const [name, make] of makers) {
    assert.throws(make, new RegExp(`^Error: ${name}: refusing to start without a caller check.*dangerouslyAllowUnauthenticated: true`));
  }
  assert.throws(() => createLedgerHttpHandler(createSelfImprovementLedger(), { token: "" }), /token must be a non-empty string/);
  assert.throws(
    () => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: "t", dangerouslyAllowUnauthenticated: true }),
    /cannot be combined/
  );
});

test("a client without the token reads the fallback, and the ledger is unchanged", async () => {
  const ledger = createSelfImprovementLedger();
  const fetch = ledgerHandlerToFetch(createLedgerHttpHandler(ledger, { token: "fleet-token", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }));
  const stranger = new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch });
  await stranger.record({ component: "tool", target: "x", change: "c", metric: "m", before: 0, after: 1 });
  assert.deepEqual(await stranger.summary(), []);
  assert.deepEqual(ledger.summary(), []);
  const node = new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch, token: "fleet-token" });
  await node.record({ component: "tool", target: "x", change: "c", metric: "m", before: 0, after: 1 });
  assert.equal((await node.summary()).length, 1);
});

test("an authorize that throws answers 401 without its error's text", async () => {
  const registry = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), {
    tenantId: "acme",
    authorize: () => { throw new Error("directory db01 unreachable"); }
  });
  const reply = await registry({ method: "POST", path: "/capability/list" });
  assert.deepEqual(reply, { status: 401, body: { error: "unauthorized" } });
});
