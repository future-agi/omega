// The adapter config becomes a workflow_runtime manifest; the kit resolves the credentials with the
// secret provider, sends them as headers, and fails readiness and dispatch when one is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./own-engine.ts";
import { main as output } from "./own-engine-output.ts";

test("with both variables the kit passes and the engine gets both headers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { kit, runtime } = await output();
  assert.equal(kit.ready, true);
  assert.equal(kit.report.manifest.manifest.kind, "workflow_runtime");
  assert.equal(kit.report.manifest.manifest.adapterFamily, "acme-scheduler");
  assert.deepEqual(kit.report.manifest.manifest.requiredCredentialRefs, ["credential:engine-token", "credential:tenant"]);
  assert.ok(kit.report.manifest.manifest.tags.includes("nightly"));
  assert.equal(runtime.requests.length, 2);
  assert.equal(typeof main, "function");
  assert.equal(String(log.mock.calls.at(-1)!.arguments[0]), "engine got: authorization Bearer <token>, x-tenant acme");
});

test("without ENGINE_TOKEN the credentials are blocked and nothing is sent", async (t) => {
  t.mock.method(console, "log", () => {});
  const { kit, runtime } = await output({ ENGINE_TENANT: "acme" });
  assert.equal(kit.credentialStatus, "blocked");
  assert.equal(kit.status, "failed");
  const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
  assert.equal(gates.readiness_ready, "failed");
  assert.equal(gates.invocation_succeeded, "failed");
  assert.equal(runtime.requests.length, 0);
});
