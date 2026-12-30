// Step 2: the waiting run outlives the process that started it. It is saved in a run store; later,
// in another process, a release manager lists what waits for sign-off and decides.
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  continueWorkflowRunRecord,
  createOmega,
  createProviderFromModel,
  workflowApprovalQueue,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  type JsonObject
} from "@future-agi/omega-core";
import { MODEL, RELEASE, readEffects, releaseTools, releaseWorkflow } from "./01-draft-and-wait.ts";
import type { Release } from "./01-draft-and-wait.ts";

export const runStore = (dir: string) => new FileWorkflowRunStore(join(dir, "runs.json")); // (1)

export async function startRelease(dir: string, release: Release, metadata: JsonObject = {}) {
  const tools = releaseTools(dir);
  const app = createOmega({ providers: [createProviderFromModel(MODEL)], tools });
  const run = await app.runWorkflow(releaseWorkflow, release);
  const workflow = releaseWorkflow.workflow;
  return runStore(dir).save({ workflow, input: { input: release }, run, metadata });
}

export async function pendingSignOffs(dir: string) {
  return workflowApprovalQueue(await runStore(dir).list("waiting")); // (2)
}

export type Decision = { readonly approved: boolean; readonly reason: string };

export async function decide(dir: string, runId: string, decision: Decision) {
  const store = runStore(dir);
  const record = await store.get(runId);
  if (record === undefined) throw new Error(`No release run ${runId}.`);
  const checkpoint = workflowRunCheckpoint(record, "latest"); // (3)
  const approvals = { "release-manager": decision };
  const input = { ...record.input, metadata: { workflowApprovals: approvals } };
  const app = createOmega({ tools: releaseTools(dir) });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const run = await runner.resume(record.workflow, input, {
    checkpoint,
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  const continued = continueWorkflowRunRecord({ // (4)
    record, workflow: record.workflow, input, run, checkpointId: checkpoint.id, source: "sign-off"
  });
  return store.save(continued);
}

export async function main(dir = ".omega/releases") {
  const first = await startRelease(dir, RELEASE);
  const second = await startRelease(dir, { version: "2.5.0", changes: ["Drops Node 20"] });
  for (const signOff of await pendingSignOffs(dir)) {
    console.log(`${signOff.approvalId} to sign off: ${String(signOff.input).split("\n")[0]}`);
  }
  const approved = await decide(dir, first.id, { approved: true, reason: "Notes match." });
  const rejected = await decide(dir, second.id, { approved: false, reason: "Needs a note." });
  for (const record of [approved, rejected]) {
    const ran = record.run.steps.filter((step) => step.status === "succeeded");
    console.log(`${record.status}: ${ran.map((step) => step.nodeId).join(" -> ")}`);
  }
  console.log(`effects: ${readEffects(dir).map((e) => `${e.op} ${e.version}`).join(", ")}`);
  console.log(`still waiting: ${(await pendingSignOffs(dir)).length}`);
  return { approved, rejected };
}

if (process.argv[1] === import.meta.filename) await main();
