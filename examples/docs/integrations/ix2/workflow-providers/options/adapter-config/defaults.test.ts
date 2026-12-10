// The adapter config's defaults: a workflow_runtime manifest with the default protocols, modalities
// and capabilities; readiness needs a rollback ref and, unless told otherwise, the a2a and webhook
// protocols.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./defaults.ts";

test("defaults, and what readiness requires", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { manifest, checks } = main();
  assert.equal(manifest.kind, "workflow_runtime");
  assert.deepEqual(manifest.requiredCredentialRefs, []);
  assert.equal(manifest.metadata?.provider, "workflow-runtime");
  assert.deepEqual(checks["defaults"].requiredCapabilities, ["workflow_run", "checkpoint", "trace_export", "eval_export", "rollback"]);
  assert.deepEqual(checks["rollback ref"].missingProtocols, ["a2a"]);
  assert.equal(checks["requires webhook"].ready, true);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "kind workflow_runtime, family workflow-runtime",
    "protocols omega,a2a,webhook",
    "modalities text,event,file",
    "capabilities workflow_run,workflow_resume,checkpoint,context_lease,trace_export,eval_export,secret_binding,rollback",
    "policy policy:workflow-runtime-adapter-promotion; tags runtime,adapter,bridge,workflow-runtime",
    "defaults         blocked; findings: missing_rollback",
    "rollback ref     blocked; findings: missing_protocol",
    "requires webhook ready; findings: none"
  ]);
});
