// Keyless test for cookbook 35. Run: node --test examples/cookbook/35-human-approved-release-workflow/index.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createOmega, echoModel } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  RELEASES,
  RELEASE_WORKFLOW,
  WRITER_SPEC,
  createModel,
  decide,
  omega,
  pendingApprovals,
  publishIfApproved,
  startRelease,
  storePath
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
// The run stores are encrypted at rest. One random key for this file, inherited by the processes it starts
// (some with their own HOME), so they all open the same stores and nothing is written to the real Omega home.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");

const HERE = fileURLToPath(new URL("./", import.meta.url));
const NOTES_240 = "Release 2.4.0\n- Faster cold start\n- Fixes the login redirect loop";
const stepTrail = (steps) => steps.map((step) => [step.nodeId, step.status, step.superstep]);

test("the draft runs once, then the run waits at the approval gate, saved where the CLI looks", async () => {
  const dir = tempDir("omega-cookbook-35-");
  const model = createModel();
  const record = await startRelease({ dir, release: RELEASES[0], model });

  assert.equal(record.status, "waiting");
  assert.equal(model.calls, 1);
  assert.deepEqual(model.requests[0].messages.map((message) => [message.role, message.content]), [
    ["system", WRITER_SPEC.instructions],
    ["user", 'Version 2.4.0. Changes: ["Faster cold start","Fixes the login redirect loop"]']
  ]);
  assert.deepEqual(stepTrail(record.run.steps), [["input", "succeeded", 0], ["draft", "succeeded", 1], ["approval", "waiting", 2]]);

  // Another process (the CLI) sees the pending approval, with the draft as the thing to review.
  const [pending, ...rest] = pendingApprovals(dir);
  assert.deepEqual(rest, []);
  assert.equal(pending.runId, record.id);
  assert.equal(pending.approvalId, "release-approval");
  assert.equal(pending.nodeId, "approval");
  assert.equal(pending.reason, "Read the release notes, then approve or reject the release.");
  assert.equal(pending.input, NOTES_240);
});

test("approve from the CLI: the publish branch runs, the draft is not re-run, and only then is the changelog written", async () => {
  const dir = tempDir("omega-cookbook-35-");
  const model = createModel();
  const record = await startRelease({ dir, release: RELEASES[0], model });
  assert.deepEqual(await publishIfApproved({ dir, runId: record.id }), { published: false, status: "waiting", action: null });

  const approved = decide(dir, record.id, { approve: true, reason: "Notes match the changes." });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.json.run.status, "succeeded");
  assert.deepEqual(approved.json.run.output, { action: "publish", version: "2.4.0", notes: NOTES_240, approvedBecause: "Notes match the changes." });
  assert.equal(approved.json.lineage.continuationCount, 1);
  assert.equal(model.calls, 1); // the CLI resumed after the draft; no model was called again

  // The evidence trail: the approval waited in superstep 2, was decided in 3, and publish ran in 4.
  const { evidence } = omega(dir, ["workflow", "evidence", record.id]).json;
  assert.equal(evidence.id, record.id);
  assert.deepEqual(stepTrail(evidence.steps), [
    ["input", "succeeded", 0],
    ["draft", "succeeded", 1],
    ["approval", "waiting", 2],
    ["approval", "succeeded", 3],
    ["publish", "succeeded", 4]
  ]);
  assert.equal(evidence.steps[3].output.approved, true);
  assert.equal(evidence.metadata.approvalId, "release-approval");
  assert.equal(evidence.metadata.approved, true);
  assert.equal(evidence.metadata.reason, "Notes match the changes.");

  // The queue is empty, and a second approve finds nothing to approve.
  assert.deepEqual(pendingApprovals(dir), []);
  const again = decide(dir, record.id, { approve: true, reason: "again" });
  assert.equal(again.status, 1);
  assert.equal(again.json.found, false);

  assert.deepEqual(await publishIfApproved({ dir, runId: record.id }), { published: true, status: "succeeded", action: "publish" });
  assert.equal(readFileSync(join(dir, "CHANGELOG.md"), "utf8"), `${NOTES_240}\n\n`);
});

test("reject from the CLI: the fallback edge runs hold instead of publish, and nothing is published", async () => {
  const dir = tempDir("omega-cookbook-35-");
  const record = await startRelease({ dir, release: RELEASES[1] });

  const rejected = decide(dir, record.id, { approve: false, reason: "Dropping Node 20 needs a migration note." });
  assert.equal(rejected.status, 0, rejected.stderr);
  // The workflow itself succeeded: it did what the graph says to do with a rejection.
  assert.equal(rejected.json.run.status, "succeeded");
  assert.deepEqual(rejected.json.run.output, { action: "hold", version: "2.5.0", rejectedBecause: "Dropping Node 20 needs a migration note." });
  const ran = rejected.json.run.steps.map((step) => step.nodeId);
  assert.ok(ran.includes("hold"));
  assert.ok(!ran.includes("publish"));

  assert.deepEqual(await publishIfApproved({ dir, runId: record.id }), { published: false, status: "succeeded", action: "hold" });
  assert.equal(existsSync(join(dir, "CHANGELOG.md")), false);
});

test("without the branch edge, a rejected release fails at the approval and never reaches publish", async () => {
  // The same graph with the `approved` edge turned into a plain edge. With no conditional edge out of
  // it, a rejected required approval fails the run at the gate. Rejections are pre-supplied here, in-process.
  const naive = {
    ...RELEASE_WORKFLOW,
    edges: RELEASE_WORKFLOW.edges.map((edge) => (edge.id === "approved" ? { id: edge.id, source: edge.source, target: edge.target } : edge))
  };
  const model = echoModel("echo");
  const app = createOmega({ providers: [model], agents: [{ ...WRITER_SPEC, model: model.id }] });
  const run = await app.runWorkflow(naive, RELEASES[1], {
    metadata: { workflowApprovals: { "release-approval": { approved: false, reason: "Not ready." } } }
  });

  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "Approval release-approval was rejected: Not ready." });
  const gate = run.steps.find((step) => step.nodeId === "approval");
  assert.equal(gate.status, "failed");
  assert.equal(gate.error, "Approval release-approval was rejected: Not ready.");
  // A rejected required approval is a core policy refusal, recorded on the step as `refusal`.
  assert.deepEqual(gate.metadata, {
    failure: "approval_rejected",
    approvalId: "release-approval",
    refusal: {
      kind: "policy",
      code: "WORKFLOW_APPROVAL_REJECTED",
      cause: "The required approval release-approval was rejected, so the run stops at this step.",
      next: "Ask the approver to approve release-approval and resume the run, or add a branch edge that routes on the decision.",
      docs: "https://docs.futureagi.com/docs/omega/reference/refusals#workflow_approval_rejected"
    }
  });
  assert.ok(!run.steps.some((step) => step.nodeId === "publish" || step.nodeId === "hold"));
});

test("from the terminal only: omega workflow run with --spec and --input-json, then approve", () => {
  const dir = tempDir("omega-cookbook-35-");
  const store = join(tempDir("omega-cookbook-35-store-"), "workflow-runs.json");
  const release = JSON.stringify(RELEASES[0]);
  const started = omega(dir, [
    "workflow", "run", `${HERE}release.workflow.json`,
    "--spec", `${HERE}release-writer.agent.json`,
    "--input-json", release,
    "--run-store", store
  ]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.json.run.status, "waiting");
  assert.equal(started.json.runStore, store);
  assert.equal(existsSync(store), true);
  assert.equal(existsSync(storePath(dir)), false); // --run-store replaced the default location

  const approvals = omega(dir, ["workflow", "approvals", "--run-store", store]);
  assert.deepEqual(approvals.json.approvals.map((item) => [item.runId, item.approvalId]), [[started.json.run.id, "release-approval"]]);

  // With one pending approval on the run, approve can infer --approval.
  const approve = omega(dir, ["workflow", "approve", started.json.run.id, "--reason", "Ship it.", "--run-store", store]);
  assert.equal(approve.status, 0, approve.stderr);
  assert.equal(approve.json.run.status, "succeeded");
  assert.equal(approve.json.run.output.action, "publish");
  // The CLI's echo provider "drafted" the notes by echoing the prompt.
  assert.equal(approve.json.run.output.notes, 'Echo: Version 2.4.0. Changes: ["Faster cold start","Fixes the login redirect loop"]');
});

test("node examples/cookbook/35-human-approved-release-workflow/index.mjs approves one release and holds the other", () => {
  // As a reader runs it: their own HOME, and no OMEGA_STORE_KEY or OMEGA_HOME. The recipe's CLI runs with another
  // HOME, so the recipe has to give it the key the run store was written with.
  const env = { ...process.env, HOME: tempDir("omega-cookbook-35-reader-") };
  for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_STORE_KEY", "OMEGA_HOME"]) delete env[name];
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^pending: release-approval for 2\.4\.0$/m);
  assert.match(run.stdout, /^pending: release-approval for 2\.5\.0$/m);
  assert.match(run.stdout, /^2\.4\.0 approved -> succeeded, output\.action=publish$/m);
  assert.match(run.stdout, /^2\.5\.0 rejected -> succeeded, output\.action=hold$/m);
  assert.match(run.stdout, /^2\.4\.0: published=true$/m);
  assert.match(run.stdout, /^2\.5\.0: published=false$/m);
  assert.match(run.stdout, /^pending after: 0$/m);
  assert.match(run.stdout, /CHANGELOG\.md:\nRelease 2\.4\.0\n- Faster cold start\n- Fixes the login redirect loop\n?$/);
});
