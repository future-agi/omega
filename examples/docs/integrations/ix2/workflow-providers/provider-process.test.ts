// The graph provider in its own process: Omega reads the manifest over HTTP, the run waits at the
// approval, the process is killed with SIGKILL, and a new process on the same file store records the
// approval (POST /approvals with the shared token), resumes the run once and refuses the second resume.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as server } from "./provider-server.ts";
import { main } from "./provider-process.ts";

test("a run survives SIGKILL of its provider process and resumes once in the next", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  assert.equal(typeof server, "function");
  const { manifest, waiting, done, again, records } = await main();
  assert.equal(manifest.protocol, "omega-runtime-adapter-bridge/v0");
  assert.ok(manifest.capabilities.includes("workflow_resume"));
  assert.equal(waiting.status, "waiting");
  assert.equal(done.status, "succeeded");
  assert.equal(again.status, "failed");
  assert.deepEqual(records.map((record) => record.status), ["waiting", "succeeded"]);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "manifest: release-notes-flow, workflow_run, workflow_resume, checkpoint, context_lease, trace_export, eval_export, secret_binding, rollback",
    "run in process 1: waiting at review",
    "process 1 killed: SIGKILL",
    "approval recorded in process 2: publish by ana@example.com",
    "resume in process 2: succeeded: Echo: Sync is twice as fast.",
    "second resume: failed",
    "run store: waiting, succeeded"
  ]);
});
