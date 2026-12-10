// The `guarded` workflow for workflow-resume-fresh-process.test.ts, and the driver the test spawns as
// separate OS processes: `node --import tsx <this file> '<json args>'`. Every model here is scripted
// (deterministic); nothing reaches the network.
//
//   input -> answer (agent carrying the `strip-marker` guardrail; its scripted reply arrives after 2 s and
//            contains MARKER) -> lookup (tool step calling `lookup_order`, a slow order service the workflow
//            carries and the app never registers) -> final
//
// P1 runs the workflow with `app.runWorkflow` and saves a snapshot of the run to a SqliteWorkflowRunStore
// on every `workflow.checkpointed` event, then the final result. A snapshot is stored as `waiting`:
// resumable from its last checkpoint (core has no "running" status; Studio keeps its own run index).
// P2 is a fresh process: it runs the negative control (a bare AgentWorkflowRunner on a fresh OmegaRuntime),
// then claims the stored run, continues it with `app.resumeWorkflow` and writes the result back onto the
// same durable run id with `continueWorkflowRunRecord`.

import { pathToFileURL } from "node:url";
import { FileTraceSink } from "./file-trace-sink.js";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonObject } from "./types.js";
import { AgentWorkflowRunner, agentWorkflowStreamEventToJson, type AgentWorkflowCheckpoint } from "./workflow.js";
import type { AgentWorkflowRunOutput, AgentWorkflowStepResult, AgentWorkflowStreamEvent } from "./workflow.js";
import { workflowRunBreakpointPause, type WorkflowBreakpoints } from "./workflow-breakpoints.js";
import { claimWaitingWorkflowRun, saveClaimedWorkflowRun } from "./workflow-run-claim.js";
import { continueWorkflowRunRecord } from "./workflow-run-lineage.js";
import { workflowRunCheckpoint, workflowRunCheckpointsThrough, type WorkflowRunCreate } from "./workflow-runs.js";

export const MARKER = "[internal-ref:7f3a]";
export const ORDER_ID = "A-1001";
export const GUARDED_INPUT = `Where is order ${ORDER_ID}?`;
export const ANSWER_DELAY_MS = 2_000;
export const LOOKUP_DELAY_MS = 1_500;
const MODEL_ID = "guarded-scripted-deterministic";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh scripted (deterministic) model: one turn, after ANSWER_DELAY_MS, whose reply contains MARKER. */
export function guardedModel() {
  return scriptedModel({
    id: MODEL_ID,
    turns: [async () => {
      await sleep(ANSWER_DELAY_MS);
      return `Order ${ORDER_ID} ships tomorrow. ${MARKER}`;
    }]
  });
}

export const answerAgent = agent({
  id: "answer-agent",
  name: "Answer",
  model: MODEL_ID,
  instructions: "Answer the customer's order question.",
  memory: false,
  guardrails: [{
    id: "strip-marker",
    description: "Remove internal reference markers from answers.",
    severity: "warn",
    stages: ["output"],
    check: ({ text }) => text.includes(MARKER)
      ? { action: "redact", text: text.split(MARKER).join("").trim(), reason: "Internal marker removed." }
      : { action: "pass" }
  }]
});

/** A slow order service. Its result names the process that served it, so a test can tell P1 from P2. */
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status.",
  inputSchema: { orderId: "string" },
  execute: async ({ orderId }: { orderId: string }) => {
    await sleep(LOOKUP_DELAY_MS);
    return { orderId, status: "shipped", servedByPid: process.pid };
  }
});

export const guarded = defineWorkflow({
  id: "guarded",
  name: "Guarded",
  steps: [
    inputStep("input"),
    agentStep("answer", answerAgent),
    toolStep("lookup", lookupOrder, { arguments: { orderId: ORDER_ID } }),
    outputStep("final")
  ]
});

/** What P1 is told: the store, the trace file, and the breakpoints of the run (none for a crash run). */
export interface P1Args { readonly role: "p1"; readonly db: string; readonly traceFile: string; readonly breakpoints?: WorkflowBreakpoints }
/** What P2 is told: the store, the run to continue, and whether to run the bare-runner control first. */
export interface P2Args { readonly role: "p2"; readonly db: string; readonly runId: string; readonly control: boolean }

/** One line P1 prints for each durable checkpoint, and when its run returns. */
export interface P1Line {
  readonly event: "started" | "checkpoint" | "returned";
  readonly runId: string;
  readonly pid: number;
  readonly checkpoints?: number;
  readonly status?: string;
}

/** What P2 prints when it is done. */
export interface P2Report {
  readonly pid: number;
  readonly checkpoint: { readonly id: string; readonly phase: string; readonly nextNodeIds: readonly string[] };
  readonly breakpointPaused: boolean;
  readonly control?: { readonly status: string; readonly error: string; readonly modelCalls: number };
  readonly appHeldToolBefore: boolean;
  readonly appHoldsToolAfter: boolean;
  readonly resumed: AgentWorkflowRunOutput;
  readonly saved: { readonly id: string; readonly status: string; readonly runId: string };
  readonly modelCalls: number;
  readonly traceKinds: readonly string[];
  readonly guardrailEvents: readonly JsonObject[];
}

/** P1: run the workflow, saving a snapshot of the run on every checkpoint, then the result. */
async function runP1(args: P1Args): Promise<void> {
  const store = await SqliteWorkflowRunStore.open(args.db);
  const app = createOmega({ providers: [guardedModel()], trace: new FileTraceSink(args.traceFile) });
  const input = { input: GUARDED_INPUT };
  const events: JsonObject[] = [];
  const steps: AgentWorkflowStepResult[] = [];
  const checkpoints: AgentWorkflowCheckpoint[] = [];
  let createdAt: string | undefined;
  const print = (line: P1Line) => process.stdout.write(`${JSON.stringify(line)}\n`);
  const onEvent = async (event: AgentWorkflowStreamEvent) => {
    events.push(agentWorkflowStreamEventToJson(event));
    if (event.kind === "workflow.started") print({ event: "started", runId: event.workflowRunId, pid: process.pid });
    if ((event.kind === "workflow.step.finished" || event.kind === "workflow.step.waiting") && event.step) steps.push(event.step);
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    checkpoints.push(event.checkpoint);
    const saved = await store.save(snapshot(event, input, steps, checkpoints, events, createdAt));
    createdAt ??= saved.createdAt;
    print({ event: "checkpoint", runId: event.workflowRunId, pid: process.pid, checkpoints: checkpoints.length });
  };
  const run = await app.runWorkflow(guarded, input.input, { onEvent, ...(args.breakpoints ? { breakpoints: args.breakpoints } : {}) });
  await store.save({ workflow: guarded.workflow, input, run, streamEvents: events, ...(createdAt ? { createdAt } : {}) });
  store.close();
  print({ event: "returned", runId: run.id, pid: process.pid, status: run.status });
}

// The run as of its last durable checkpoint: resumable from that checkpoint, so stored as `waiting`.
function snapshot(
  event: AgentWorkflowStreamEvent,
  input: { readonly input: string },
  steps: readonly AgentWorkflowStepResult[],
  checkpoints: readonly AgentWorkflowCheckpoint[],
  events: readonly JsonObject[],
  createdAt: string | undefined
): WorkflowRunCreate {
  const last = checkpoints.at(-1)!;
  const startedAt = typeof events[0]?.timestamp === "string" ? events[0].timestamp : event.timestamp;
  return {
    workflow: guarded.workflow,
    input,
    run: {
      id: event.workflowRunId,
      workflowId: event.workflowId,
      traceId: event.traceId,
      status: "waiting",
      startedAt,
      endedAt: event.timestamp,
      supersteps: last.superstep + 1,
      output: { inFlight: { lastCheckpointId: last.id } },
      steps: [...steps],
      checkpoints: [...checkpoints]
    },
    streamEvents: [...events],
    metadata: { snapshot: "checkpoint" },
    ...(createdAt ? { createdAt } : {})
  };
}

/** P2: the bare-runner control (optional), then claim, `app.resumeWorkflow` and save onto the same run id. */
async function runP2(args: P2Args): Promise<void> {
  const store = await SqliteWorkflowRunStore.open(args.db);
  const record = await store.get(args.runId);
  if (record === undefined) throw new Error(`run ${args.runId} is not stored`);
  const pause = workflowRunBreakpointPause(record.run);
  const checkpoint = workflowRunCheckpoint(record, pause?.checkpointId ?? "latest");
  const previousCheckpoints = workflowRunCheckpointsThrough(record, checkpoint);
  const previous = { checkpoint, previousSteps: record.run.steps, previousCheckpoints };
  let control: P2Report["control"];
  if (args.control) {
    // Negative control in this same fresh process: the stored JSON graph on a bare runner and a fresh runtime.
    const controlModel = guardedModel();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(controlModel), trace: new InMemoryTraceSink() });
    const result = await new AgentWorkflowRunner({ runtime, agents: [answerAgent.spec] }).resume(record.workflow, record.input, previous);
    const output = result.output as JsonObject;
    control = { status: result.status, error: String(output.error ?? ""), modelCalls: controlModel.calls };
  }
  const trace = new InMemoryTraceSink();
  const model = guardedModel();
  const app = createOmega({ providers: [model], trace });
  const appHeldToolBefore = app.tools.get("lookup_order") !== undefined;
  const claim = await claimWaitingWorkflowRun(store, record.id, { source: "fresh-process", expectedCheckpointId: record.run.checkpoints.at(-1)!.id });
  const events: JsonObject[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => { events.push(agentWorkflowStreamEventToJson(event)); };
  const resumed = await app.resumeWorkflow(guarded, record.input.input, { ...previous, onEvent });
  const continuation = continueWorkflowRunRecord({
    record: claim.record, workflow: guarded.workflow, input: record.input, run: resumed, streamEvents: events,
    checkpointId: checkpoint.id, source: "fresh-process"
  });
  const saved = await saveClaimedWorkflowRun(store, continuation, claim.claimId);
  store.close();
  const traceEvents = await trace.list();
  const report: P2Report = {
    pid: process.pid,
    checkpoint: { id: checkpoint.id, phase: checkpoint.phase, nextNodeIds: checkpoint.nextNodeIds },
    breakpointPaused: pause !== undefined,
    ...(control !== undefined ? { control } : {}),
    appHeldToolBefore,
    appHoldsToolAfter: app.tools.get("lookup_order") !== undefined,
    resumed,
    saved: { id: saved.id, status: saved.status, runId: saved.run.id },
    modelCalls: model.calls,
    traceKinds: traceEvents.map((event) => event.kind),
    guardrailEvents: traceEvents.filter((event) => event.kind.startsWith("guardrail.")).map((event) => ({ kind: event.kind, ...event.data }))
  };
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

async function main(): Promise<void> {
  const args = JSON.parse(process.argv[2] ?? "{}") as P1Args | P2Args;
  if (args.role === "p1") return runP1(args);
  if (args.role === "p2") return runP2(args);
  throw new Error(`unknown role: ${JSON.stringify(args)}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
