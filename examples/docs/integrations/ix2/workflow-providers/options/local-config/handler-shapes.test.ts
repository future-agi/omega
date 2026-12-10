// The handler receives the job's fields; the provider fills in status, artifact and trace refs the
// answer leaves out; the config's labels reach the manifest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";
import { dispatchOmegaRuntimeAdapterBridge } from "@omega/core";
import { main } from "./handler-shapes.ts";

test("the request, the filled-in answer and the manifest labels", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { provider, request, invocation } = await main();
  assert.equal(request!.adapterId, "invoice-batch");
  assert.deepEqual(request!.metadata, { region: "eu" });
  assert.equal(invocation.status, "succeeded", "no status in the answer reads as succeeded");
  assert.equal(invocation.parentInvocationId, "nightly-1");
  assert.deepEqual(invocation.expectedEvidence, ["trace:batch-7"]);
  assert.equal(provider.manifest.metadata?.team, "payments");
  assert.equal(provider.manifest.metadata?.rollbackRef, "rollback:invoice-batch-1.3");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "handler got: id, adapterId, operation, objective, parentInvocationId, conversationId, expectedEvidence, metadata",
    "answer: succeeded, artifacts artifact:batch-7:summary, traces trace:batch-7",
    "manifest: invoice-batch 1.4.0, family acme-billing",
    "  tags runtime,adapter,bridge,workflow-runtime,local-workflow-provider,billing; evidence eval:invoice-smoke"
  ]);
});

test("without a handler, the default one completes every job; a fixed port is used as given", async () => {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({ port: 0 });
  try {
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, { operation: "workflow_run", objective: "anything" }, { headers: provider.headers });
    assert.equal(invocation.status, "succeeded");
    assert.equal(invocation.output, "local workflow completed: anything");
    assert.equal(provider.manifest.id, "omega-local-workflow-provider");
  } finally {
    await provider.close();
  }
});
