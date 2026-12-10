// The local provider serves the bridge on 127.0.0.1: /invoke runs the handler, /status returns the
// stored answer, /manifest describes it, a packet for another adapter is refused, and a call without
// the provider's bearer token is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";
import { main } from "./serve-a-handler.ts";
import { main as throwing } from "./throwing-handler.ts";

test("the handler runs once per job, and the status route returns its stored answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { provider, invocation, polled } = await main();
  assert.equal(invocation.status, "succeeded");
  assert.deepEqual(polled.invocation.artifactRefs, ["report:batch-2026-09-25"]);
  assert.match(provider.url, /^http:\/\/127\.0\.0\.1:\d+\/invoke$/);
  assert.equal(provider.manifest.kind, "workflow_runtime");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "run: succeeded: Checked batch 2026-09-25: 3 invoices, 1 flagged.",
    "status route: succeeded, artifacts report:batch-2026-09-25"
  ]);
});

test("the manifest route, an unknown job, a foreign packet and a call without the token", async () => {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "invoice-batch", name: "Invoice batch", version: "1.4.0" });
  try {
    const manifest = await (await fetch(provider.manifestUrl)).json();
    assert.equal(manifest.id, "invoice-batch");
    // GET /manifest serves the configured manifest: the same name and version as in code.
    assert.equal(manifest.name, "Invoice batch");
    assert.equal(manifest.version, "1.4.0");
    assert.equal(provider.manifest.name, "Invoice batch");
    const missing = await fetch(provider.statusUrl.replace("{invocationId}", "nope"), { headers: provider.headers });
    assert.equal(missing.status, 404);
    const json = { ...provider.headers, "content-type": "application/json" };
    const foreign = await fetch(provider.url, { method: "POST", headers: json, body: JSON.stringify({ protocol: "x", adapterId: "other", invocation: {} }) });
    assert.equal(foreign.status, 400);
    assert.deepEqual(await foreign.json(), { status: "failed", output: "Invalid Omega workflow runtime packet." });
    const anonymous = await fetch(provider.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol: "omega-runtime-adapter-bridge/v0", adapterId: "invoice-batch", invocation: { objective: "x" } })
    });
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { status: "failed", code: "token_required", output: "Request refused: send the provider's token as Authorization: Bearer <token>." });
  } finally {
    await provider.close();
  }
});

test("a handler that throws fails that job with a 500, and the provider keeps serving", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { failed, polled, next } = await throwing();
  assert.equal(failed.status, "failed");
  assert.equal(failed.output, "Workflow handler failed: ledger unreachable");
  assert.equal(polled.status, "failed");
  assert.equal(next.status, "succeeded");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "first job: failed: Workflow handler failed: ledger unreachable",
    "status route: failed",
    "next job: succeeded: Checked batch 2."
  ]);
});
