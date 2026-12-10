// The two package kits pass with their defaults: the local kit dispatches and polls; the graph kit
// also waits at the approval, records it through the approval call and resumes from the checkpoint.
// Both check the request boundary. The local kit resumes nothing, so it has seven request_boundary_* gates
// and no approvals gate; the graph kit also proves the approvals refusal on a run that waits: eight.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./admit-with-the-kit.ts";

test("both kits pass and produce workflow-runtime evidence", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { local, graph } = await main();
  assert.equal(local.ready, true);
  assert.equal(graph.ready, true);
  assert.deepEqual(graph.report.gates.map((gate) => gate.id), [
    "manifest_schema", "readiness_ready", "lifecycle_promoted", "invocation_succeeded", "status_poll_succeeded",
    "resume_source_waiting", "resume_checkpoint_evidence", "resume_prepared", "resume_succeeded", "resume_poll_succeeded",
    "request_boundary_control", "request_boundary_credential", "request_boundary_status_credential",
    "request_boundary_content_type", "request_boundary_origin", "request_boundary_host", "request_boundary_body_size",
    "request_boundary_metadata_approvals",
    "registry_payload", "no_secret_values"
  ]);
  assert.equal(local.report.gates.some((gate) => gate.id === "request_boundary_metadata_approvals"), false);
  assert.equal(local.protocol, "omega-workflow-runtime-provider-conformance-kit/v0");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "invoice-batch: passed, ready true, 14/14 gates",
    "  dispatch succeeded, poll succeeded, resume -",
    "  evidence workflow_runtime_provider_conformance, receipt workflow_runtime_provider_conformance",
    "release-notes-flow: passed, ready true, 20/20 gates",
    "  dispatch waiting, poll waiting, resume succeeded",
    "  evidence workflow_runtime_provider_conformance, receipt workflow_runtime_provider_conformance"
  ]);
});
