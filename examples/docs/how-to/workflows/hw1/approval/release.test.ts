// "Pause for human approval": each step on its own, then the page's terminal commands against a
// real store, run by the built CLI in another process.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FileWorkflowRunStore, createOmega, createProviderFromModel, workflowApprovalQueue } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { omega, tempDir } from "../plumbing.ts";
import { RELEASES, fixture, notesFor } from "./check.ts";
import { main, publishIfApproved, release, startRelease, writer } from "./release.ts";

const trail = (steps: readonly { nodeId: string; status: string; superstep: number }[]) =>
  steps.map((step) => [step.nodeId, step.status, step.superstep]);
const oneDraft = (index: number) => ({ exchanges: [fixture.exchanges[index]!] });

test("step 1: the writer is offered no tools, and only an approved run takes the publish edge", () => {
  assert.deepEqual(writer.spec.tools, []);
  const branch = release.workflow.edges.find((edge) => edge.target === "publish")!;
  assert.equal(branch.kind, "branch");
  assert.deepEqual(branch.condition, { path: "output.approved", equals: true });
  assert.equal(release.workflow.edges.find((edge) => edge.target === "hold")!.kind, "fallback");
  assert.equal(release.workflow.outputNodeId, "final");
});

test("step 2: the draft runs once, then the run waits at the approval, saved in the store", async (t) => {
  const dir = tempDir("omega-howto-approval-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "runs.json");
  const { result: saved, requests } = await withReplay(oneDraft(0), () => startRelease(RELEASES[0]!, store));

  assert.equal(saved.status, "waiting");
  assert.deepEqual(trail(saved.run.steps), [["input", "succeeded", 0], ["draft", "succeeded", 1], ["approval", "waiting", 2]]);
  assert.equal(saved.run.checkpoints.at(-1)!.phase, "waiting");
  // The model saw the writer's instructions and the rendered prompt, and was offered no tools.
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.view.system, writer.spec.instructions);
  assert.deepEqual(requests[0]!.view.tools, []);
  assert.equal(requests[0]!.view.messages.at(-1)!.text, 'Version 2.4.0. Changes: ["Faster cold start","Fixes the login redirect loop"]');

  // The store holds the waiting run, and its approval is in the queue with the draft as its input.
  const [request, ...rest] = workflowApprovalQueue(await new FileWorkflowRunStore(store).list("waiting"));
  assert.deepEqual(rest, []);
  assert.equal(request!.runId, saved.id);
  assert.equal(request!.approvalId, "release-approval");
  assert.equal(request!.nodeId, "approval");
  assert.equal(request!.input, notesFor(RELEASES[0]!));
});

test("step 3: the page's commands list, read, approve and reject in another process, with no model call", async (t) => {
  const dir = tempDir("omega-howto-approval-cli-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, ".omega/workflow-runs.json"); // where the CLI looks by default
  const { result: [first, second] } = await withReplay(fixture, async () => [
    await startRelease(RELEASES[0]!, store),
    await startRelease(RELEASES[1]!, store)
  ]);

  const approvals = omega(dir, ["workflow", "approvals"]);
  assert.equal(approvals.status, 0, approvals.stderr);
  assert.match(approvals.stdout, /^Approvals: 2$/m);
  assert.match(approvals.stdout, new RegExp(`^- ${first!.id} approval=release-approval workflow=release node=approval `, "m"));

  const get = omega(dir, ["workflow", "get", first!.id]);
  assert.equal(get.status, 0, get.stderr);
  assert.match(get.stdout, /^Status: waiting$/m);
  assert.ok(get.stdout.includes(JSON.stringify(notesFor(RELEASES[0]!))), "get shows the draft to review");

  const approve = omega(dir, ["workflow", "approve", first!.id, "--reason", "Notes match the changes."]);
  assert.equal(approve.status, 0, approve.stderr);
  const reject = omega(dir, ["workflow", "approve", second!.id, "--reject", "--reason", "Needs a migration note."]);
  assert.equal(reject.status, 0, reject.stderr);

  const records = new FileWorkflowRunStore(store);
  const approved = (await records.get(first!.id))!;
  const held = (await records.get(second!.id))!;
  assert.equal(approved.status, "succeeded");
  assert.deepEqual(approved.run.output, { action: "publish", version: "2.4.0", notes: notesFor(RELEASES[0]!) });
  // The draft was restored from the checkpoint, not run again: it ran once, in superstep 1.
  assert.deepEqual(approved.run.steps.filter((step) => step.nodeId === "draft").map((step) => step.superstep), [1]);
  assert.equal(held.status, "succeeded", "a rejected release still ends succeeded: the graph held it");
  assert.deepEqual(held.run.output, { action: "hold", version: "2.5.0", because: "Needs a migration note." });
  assert.ok(!held.run.steps.some((step) => step.nodeId === "publish"));
  assert.deepEqual(workflowApprovalQueue(await records.list()), []);

  // A decided run is no longer in the queue, so a second decision finds nothing.
  const again = omega(dir, ["workflow", "approve", first!.id, "--approval", "release-approval"]);
  assert.equal(again.status, 1);
  assert.match(again.stdout, new RegExp(`^Workflow approval not found: ${first!.id} approval=release-approval$`, "m"));
  // Without --approval, the CLI finds no pending approval to infer, and says so.
  const unnamed = omega(dir, ["workflow", "approve", first!.id]);
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stderr, new RegExp(`Approval id required for ${first!.id}\\. Use omega workflow approvals --run-store \\.omega/workflow-runs\\.json`));
});

test("step 4: only a run that took the publish branch writes the changelog", async (t) => {
  const dir = tempDir("omega-howto-approval-publish-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, ".omega/workflow-runs.json");
  const changelog = join(dir, "CHANGELOG.md");
  const { result: [first, second] } = await withReplay(fixture, async () => [
    await startRelease(RELEASES[0]!, store),
    await startRelease(RELEASES[1]!, store)
  ]);

  assert.equal(await publishIfApproved(first!.id, store, changelog), false, "a waiting run is not published");
  assert.equal(existsSync(changelog), false);
  omega(dir, ["workflow", "approve", first!.id]);
  omega(dir, ["workflow", "approve", second!.id, "--reject", "--reason", "Not ready."]); // a rejection needs a reason (RL G9)
  assert.equal(await publishIfApproved(first!.id, store, changelog), true);
  assert.equal(await publishIfApproved(second!.id, store, changelog), false);
  assert.equal(readFileSync(changelog, "utf8"), `${notesFor(RELEASES[0]!)}\n\n`);
});

test("without the branch edge, a rejected release fails at the approval and never reaches publish", async () => {
  const naive = {
    ...release.workflow,
    edges: release.workflow.edges.map((edge) =>
      edge.target === "publish" ? { id: edge.id, source: edge.source, target: edge.target } : edge)
  };
  const { result: run } = await withReplay(oneDraft(1), () =>
    createOmega({ providers: [createProviderFromModel(MODELS.openai)] }).runWorkflow(naive, RELEASES[1]!, {
      agents: [writer],
      metadata: { workflowApprovals: { "release-approval": { approved: false, reason: "Not ready." } } }
    }));
  // With no conditional edge out of it, a rejected required approval fails the run at the gate.
  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "Approval release-approval was rejected: Not ready." });
  const gate = run.steps.find((step) => step.nodeId === "approval")!;
  assert.equal(gate.status, "failed");
  assert.equal(gate.error, "Approval release-approval was rejected: Not ready.");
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

test("main starts one release and leaves it waiting", async (t) => {
  const dir = tempDir("omega-howto-approval-main-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay(oneDraft(0), () => main(join(dir, "runs.json")));
  assert.equal(result.status, "waiting");
});
