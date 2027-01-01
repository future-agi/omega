// Step 3: a crash while the release publishes loses nothing. Each checkpoint of a continuing run is
// written to disk before the next round starts, and `recover` resumes any run a crash interrupted.
//   node --import tsx 03-survive-a-crash.ts pending | approve <runId> <why> | reject … | recover
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  continueWorkflowRunRecord,
  createOmega,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowStreamEvent,
  type ToolDefinition,
  type WorkflowRunRecord
} from "@future-agi/omega-core";
import { releaseTools } from "./01-draft-and-wait.ts";
import { pendingSignOffs, runStore, type Decision } from "./02-decide-later.ts";

interface Progress {
  readonly runId: string;
  readonly input: AgentWorkflowRunInput;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

const progressDir = (dir: string) => join(dir, "in-progress");

export function saveProgress(dir: string, runId: string, input: AgentWorkflowRunInput) {
  const file = join(progressDir(dir), `${runId}.json`);
  mkdirSync(progressDir(dir), { recursive: true });
  return (event: AgentWorkflowStreamEvent) => { // (1)
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    const progress: Progress = { runId, input, checkpoint: event.checkpoint };
    writeFileSync(`${file}.tmp`, JSON.stringify(progress));
    renameSync(`${file}.tmp`, file); // (2)
  };
}

export async function continueRun(
  dir: string,
  record: WorkflowRunRecord,
  input: AgentWorkflowRunInput,
  checkpoint: AgentWorkflowCheckpoint,
  tools: readonly ToolDefinition[] = releaseTools(dir)
) {
  const onEvent = saveProgress(dir, record.id, input);
  const runner = new AgentWorkflowRunner({ runtime: createOmega({ tools }).runtime, onEvent });
  const run = await runner.resume(record.workflow, input, {
    checkpoint,
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  const saved = await runStore(dir).save(continueWorkflowRunRecord({
    record, workflow: record.workflow, input, run, checkpointId: checkpoint.id, source: "desk"
  }));
  rmSync(join(progressDir(dir), `${record.id}.json`), { force: true }); // (3)
  return saved;
}

export async function decide(
  dir: string,
  runId: string,
  decision: Decision,
  tools?: readonly ToolDefinition[]
) {
  const record = await runStore(dir).get(runId);
  if (record === undefined) throw new Error(`No release run ${runId}.`);
  const approvals = { "release-manager": decision };
  const input = { ...record.input, metadata: { workflowApprovals: approvals } };
  return continueRun(dir, record, input, workflowRunCheckpoint(record, "latest"), tools);
}

export async function recover(dir: string) {
  const recovered: WorkflowRunRecord[] = [];
  const files = existsSync(progressDir(dir)) ? readdirSync(progressDir(dir)) : [];
  for (const name of files.filter((file) => file.endsWith(".json"))) {
    const progress = JSON.parse(readFileSync(join(progressDir(dir), name), "utf8")) as Progress;
    const record = await runStore(dir).get(progress.runId);
    if (record === undefined) continue;
    recovered.push(await continueRun(dir, record, progress.input, progress.checkpoint)); // (1)
  }
  return recovered;
}

export async function main(dir = ".omega/releases", args = process.argv.slice(2)) {
  const [command, runId = "", ...why] = args;
  if (command === "approve" || command === "reject") {
    const decision = { approved: command === "approve", reason: why.join(" ") || command };
    const record = await decide(dir, runId, decision);
    console.log(`${record.id}: ${record.status}`);
  } else if (command === "recover") {
    for (const record of await recover(dir)) {
      console.log(`recovered ${record.id}: ${record.status}`);
    }
  } else {
    for (const signOff of await pendingSignOffs(dir)) {
      console.log(`${signOff.runId}: ${String(signOff.input).split("\n")[0]}`);
    }
  }
}

if (process.argv[1] === import.meta.filename) await main();
