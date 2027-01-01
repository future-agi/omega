// Tutorial "Summarize a week of feedback", step 5: survive a failure mid-batch. Every checkpoint is
// saved to a file as the run takes it. When an item fails, a resume from the saved checkpoint runs
// only the items that did not finish; the map step's child-run records show which ones those were.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowChildRun,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type ToolDefinition
} from "@future-agi/omega-core";
import {
  expectStatus,
  feedbackApp,
  readFeedback,
  type Feedback,
  type ItemSummary
} from "./01-summarize-one.ts";
import { escalationTools, nightlyDigest, onCall, pendingEscalations } from "./04-escalate.ts";

interface Saved {
  readonly input: AgentWorkflowRunInput;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

/** Writes each checkpoint to `<dir>/checkpoint.json` before the next round starts. */
export function saveCheckpoints(dir: string, input: AgentWorkflowRunInput) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "checkpoint.json");
  return (event: AgentWorkflowStreamEvent) => { // (1)
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    const saved: Saved = { input, checkpoint: event.checkpoint };
    writeFileSync(`${file}.tmp`, JSON.stringify(saved));
    renameSync(`${file}.tmp`, file);
  };
}

export async function startNight(dir: string, items: Feedback[], tools: ToolDefinition[]) {
  const input = { input: { items } };
  const app = feedbackApp(tools);
  return app.runWorkflow(nightlyDigest, input.input, { onEvent: saveCheckpoints(dir, input) });
}

export function readSaved(dir: string): Saved {
  return JSON.parse(readFileSync(join(dir, "checkpoint.json"), "utf8")) as Saved;
}

export async function resumeNight(dir: string, tools: ToolDefinition[], approvals?: JsonObject) {
  const { input: saved, checkpoint } = readSaved(dir);
  const input = { ...saved, metadata: { workflowApprovals: approvals ?? {} } };
  const app = feedbackApp(tools);
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    onEvent: saveCheckpoints(dir, input)
  });
  return runner.resume(nightlyDigest.workflow, input, { checkpoint }); // (2)
}

/** The map step's latest record of each item's child run: its index, status and run id. */
export function itemRuns(run: AgentWorkflowRunOutput): readonly AgentWorkflowChildRun[] {
  return run.steps.filter((step) => step.nodeId === "summaries").at(-1)?.childRuns ?? []; // (1)
}

export async function main(dir = ".omega/feedback") {
  const log: string[] = [];
  const items = await readFeedback();
  const first = await startNight(dir, items, escalationTools(log));
  const error = (first.output as { error?: string } | null)?.error;
  console.log(`${first.status}: ${error ?? "no item failed"}`); // (2)
  const { checkpoint } = readSaved(dir);
  console.log(`saved: the ${checkpoint.phase} checkpoint of round ${checkpoint.superstep}`);

  const second = await resumeNight(dir, escalationTools(log)); // (3)
  expectStatus(second, "waiting", "succeeded");
  const before = new Map(itemRuns(first).map((child) => [child.index, child]));
  const label = (child: AgentWorkflowChildRun) => {
    const earlier = before.get(child.index);
    if (earlier?.runId === child.runId) return "kept"; // (4)
    if (earlier?.status === "waiting") return "resumed";
    return earlier === undefined ? "first run" : "run again";
  };
  console.log(`${second.status} after resume`);
  for (const what of ["kept", "resumed", "run again", "first run"]) {
    const runs = itemRuns(second).filter((child) => label(child) === what);
    const ids = runs.map((child) => items[child.index!]!.id);
    if (ids.length > 0) console.log(`  ${what}: ${ids.join(", ")}`);
  }

  const approvals: JsonObject = {};
  for (const request of pendingEscalations(items, second)) {
    approvals[request.approvalId] = onCall(request.input as ItemSummary);
  }
  const third = await resumeNight(dir, escalationTools(log), approvals);
  expectStatus(third, "succeeded");
  console.log(`${third.status} after the on-call decisions: ${log.join(", ")}`);
  return { first, second, third, log };
}

if (process.argv[1] === import.meta.filename) await main();
