// resume continues the waiting run from the checkpoint the dispatch left; resumePoll: false skips the
// last poll, which turns the whole report into a warning (score 0.75) rather than a pass.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./resume.ts";

test("the resume gates, the skipped poll and the evidence", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report, evidence, receipt } = await main();
  assert.equal(report.invocation?.record.invocation.status, "waiting");
  assert.equal(report.resume?.record.invocation.status, "succeeded");
  const resumeMetadata = report.resume?.record.invocation.metadata ?? {};
  assert.equal(resumeMetadata.previousInvocationId, report.invocation?.record.invocation.id, "defaults to the dispatch");
  assert.match(String(resumeMetadata.checkpointId), /\S/);
  assert.ok(report.lifecycle.lifecycle.evidenceRefs.includes("eval:notes-smoke"));
  assert.ok(report.manifest.tags.includes("release-notes"));
  assert.equal(evidence.uri, "s3://evidence/notes.json");
  assert.match(evidence.fingerprint ?? "", /^[0-9a-f]{64}$/, "a sha256 of the report");
  assert.equal(receipt.generatedAt, "2026-09-25T09:00:00.000Z");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "manifest_schema            passed",
    "readiness_ready            passed",
    "lifecycle_promoted         passed",
    "invocation_succeeded       passed",
    "status_poll_succeeded      passed",
    "resume_source_waiting      passed",
    "resume_checkpoint_evidence passed",
    "resume_prepared            passed",
    "resume_succeeded           passed",
    "resume_poll_succeeded      skipped",
    "registry_payload           passed",
    "no_secret_values           passed",
    "report: warning",
    "evidence workflow_runtime_provider_conformance score 0.75; receipt release-notes"
  ]);
});
