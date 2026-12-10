// The bounded-loop sample, "draft, review, revise until approved, max 3", for the loop tests and the driver
// workflow-loops-fresh-process.test.ts spawns as separate OS processes: `node --import tsx <this file> '<json args>'`.
// Both models are functionModel (deterministic): each reply is a function of the request, never of a call count, so
// a fresh process answers exactly as the first one would. Nothing reaches the network.
//
//   brief -> draft (writer) -> review (reviewer) --revise: loop until output.content == "APPROVED", max 3--> draft
//                                                \--fallback (taken once the loop ends)--> publish
//
// The writer reads the version in the reviewer's feedback ("Draft v1") and writes the next one ("Draft v2: ...");
// the reviewer approves a draft whose version is `approveAt` or more, and never when `approveAt` is null.

import { pathToFileURL } from "node:url";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, workflowEdge } from "./framework.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelRequest } from "./types.js";
import { agentWorkflowStreamEventToJson, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type AgentWorkflowStepResult } from "./workflow.js";
import type { AgentWorkflowStreamEvent } from "./workflow.js";
import { workflowLoopEdge } from "./workflow-loop-graph.js";
import { workflowRunCheckpoint, workflowRunCheckpointsThrough, type WorkflowRunCreate } from "./workflow-runs.js";

export const WRITER_MODEL = "loop-writer-deterministic";
export const REVIEWER_MODEL = "loop-reviewer-deterministic";
export const BRIEF = "Announce bounded loops in Studio";
export const APPROVED = "APPROVED";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The highest "Draft vN" in `text`, or 0. */
export function draftVersion(text: string): number {
  return Math.max(0, ...[...text.matchAll(/Draft v(\d+)/g)].map((match) => Number(match[1])));
}

function lastUserText(request: ModelRequest): string {
  const user = [...request.messages].reverse().find((message) => message.role === "user");
  return typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
}

export interface LoopModelOptions {
  /** The draft version the reviewer approves (that one or later); null: it never approves. */
  readonly approveAt: number | null;
  /** How long the writer takes per draft, so a test can kill a process mid-pass. */
  readonly writerDelayMs?: number;
}

/** A fresh writer and reviewer (functionModel, deterministic). */
export function loopModels(options: LoopModelOptions) {
  const writer = functionModel({
    id: WRITER_MODEL,
    respond: async (request) => {
      if (options.writerDelayMs !== undefined) await sleep(options.writerDelayMs);
      return `Draft v${draftVersion(lastUserText(request)) + 1}: ${BRIEF}.`;
    }
  });
  const reviewer = functionModel({
    id: REVIEWER_MODEL,
    respond: (request) => {
      const version = draftVersion(lastUserText(request));
      return options.approveAt !== null && version >= options.approveAt ? APPROVED : `REVISE: Draft v${version} needs a sharper first line.`;
    }
  });
  return { writer, reviewer };
}

export const writerAgent = agent({
  id: "writer", name: "Writer", model: WRITER_MODEL, memory: false,
  instructions: "Write the announcement; when there is feedback, write the next draft."
});

export const reviewerAgent = agent({
  id: "reviewer", name: "Reviewer", model: REVIEWER_MODEL, memory: false,
  instructions: `Reply ${APPROVED} when the draft is ready, else REVISE: and what to change.`
});

/** The sample graph: revise until the reviewer approves, at most `maxPasses` passes. */
export function revisionLoop(maxPasses = 3) {
  return defineWorkflow({
    id: "revise-until-approved",
    name: "Draft, review, revise until approved",
    steps: [
      inputStep("brief"),
      // A node's output is its latest pass's: on pass 2 the writer gets the reviewer's pass-1 feedback.
      agentStep("draft", writerAgent, { input: { brief: "{{input}}", feedback: "{{nodes.review.content}}" } }),
      agentStep("review", reviewerAgent, { input: { draft: "{{nodes.draft.content}}" } }),
      outputStep("publish", { input: { draft: "{{nodes.draft.content}}", verdict: "{{nodes.review.content}}" } })
    ],
    edges: [
      workflowEdge("brief", "draft"),
      workflowEdge("draft", "review"),
      workflowLoopEdge("review", "draft", {
        id: "revise", label: "revise until approved", until: { path: "output.content", equals: APPROVED }, maxPasses
      }),
      workflowEdge("review", "publish", { kind: "fallback", label: "once the loop ends" })
    ]
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The fresh-process driver. P1 runs the sample and saves a snapshot of the run to a SqliteWorkflowRunStore on every
// checkpoint (stored as `waiting`: resumable from its last checkpoint), printing one line per checkpoint. P2 is a
// fresh process: it reads the stored run, resumes it from its last checkpoint with `app.resumeWorkflow`, and prints
// the result and how many model calls it made.

export interface LoopP1Args { readonly role: "p1"; readonly db: string; readonly approveAt: number | null; readonly writerDelayMs: number }
export interface LoopP2Args { readonly role: "p2"; readonly db: string; readonly runId: string; readonly approveAt: number | null }
export interface LoopP1Line { readonly event: "started" | "checkpoint" | "returned"; readonly runId: string; readonly pid: number; readonly checkpoints?: number }
export interface LoopP2Report {
  readonly pid: number;
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly resumed: AgentWorkflowRunOutput;
  readonly writerCalls: number;
  readonly reviewerCalls: number;
  readonly events: readonly JsonObject[];
}

async function runP1(args: LoopP1Args): Promise<void> {
  const store = await SqliteWorkflowRunStore.open(args.db);
  const { writer, reviewer } = loopModels({ approveAt: args.approveAt, writerDelayMs: args.writerDelayMs });
  const app = createOmega({ providers: [writer, reviewer] });
  const sample = revisionLoop();
  const input = { input: BRIEF };
  const steps: AgentWorkflowStepResult[] = [];
  const checkpoints: AgentWorkflowCheckpoint[] = [];
  let createdAt: string | undefined;
  const print = (line: LoopP1Line) => process.stdout.write(`${JSON.stringify(line)}\n`);
  const onEvent = async (event: AgentWorkflowStreamEvent) => {
    if (event.kind === "workflow.started") print({ event: "started", runId: event.workflowRunId, pid: process.pid });
    if ((event.kind === "workflow.step.finished" || event.kind === "workflow.step.waiting") && event.step) steps.push(event.step);
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    checkpoints.push(event.checkpoint);
    const last = event.checkpoint;
    const snapshot: WorkflowRunCreate = {
      workflow: sample.workflow, input,
      run: {
        id: event.workflowRunId, workflowId: event.workflowId, traceId: event.traceId, status: "waiting", startedAt: event.timestamp,
        endedAt: event.timestamp, supersteps: last.superstep + 1, output: { inFlight: { lastCheckpointId: last.id } },
        steps: [...steps], checkpoints: [...checkpoints]
      },
      metadata: { snapshot: "checkpoint" },
      ...(createdAt === undefined ? {} : { createdAt })
    };
    const saved = await store.save(snapshot);
    createdAt ??= saved.createdAt;
    print({ event: "checkpoint", runId: event.workflowRunId, pid: process.pid, checkpoints: checkpoints.length });
  };
  const run = await app.runWorkflow(sample, input.input, { onEvent });
  await store.save({ workflow: sample.workflow, input, run, ...(createdAt === undefined ? {} : { createdAt }) });
  store.close();
  print({ event: "returned", runId: run.id, pid: process.pid });
}

async function runP2(args: LoopP2Args): Promise<void> {
  const store = await SqliteWorkflowRunStore.open(args.db);
  const record = await store.get(args.runId);
  if (record === undefined) throw new Error(`run ${args.runId} is not stored`);
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const { writer, reviewer } = loopModels({ approveAt: args.approveAt });
  const app = createOmega({ providers: [writer, reviewer] });
  const events: JsonObject[] = [];
  const resumed = await app.resumeWorkflow(revisionLoop(), record.input.input, {
    checkpoint, previousSteps: record.run.steps, previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint),
    onEvent: (event) => { events.push(agentWorkflowStreamEventToJson(event)); }
  });
  store.close();
  const report: LoopP2Report = { pid: process.pid, checkpoint, resumed, writerCalls: writer.calls, reviewerCalls: reviewer.calls, events };
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = JSON.parse(process.argv[2] ?? "{}") as LoopP1Args | LoopP2Args;
  (args.role === "p1" ? runP1(args) : runP2(args)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
