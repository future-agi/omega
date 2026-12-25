// A run's local trace as spans: one concern, pure. The trace events of one run (local-trace.ts) become the spans the
// trace view draws: the run, each execution of a step (a retry or a Continue opens another), and the model and tool
// calls inside a step, each with its start, end and status, and a short line of counts or the error.
//
// Threat model: the trace (the drawer and `GET /runs/{runId}/trace`) must never claim a state the run is not in, and
// must say what every other Studio view says about the run. Events alone cannot, in five ways: a process that dies
// (a crash, SIGKILL, a stop while a call waits, a reload) records no end for what it was running; a run is several
// attempts (a Continue, a decision's resume), each a new root workflow run id; a nested workflow's own start and end,
// were they ever recorded, are not the run's; trace writes are best effort, so an end can be missing; and a tool call
// waiting for a person records nothing until it runs, while its attempt (and so the run index) still says running.
// So nothing here infers liveness. Attempts are named on every event by the executor that ran them
// (`data.attempt`); a new attempt ends the previous one, whose open spans become `interrupted` and whose waits become
// `waited`; and the two records the page's header reads, the run's status in Studio's run index and its tool calls
// waiting for a decision, settle every span last through the one rule every view uses (trace-liveness.ts).

import type { TraceEvent } from "@omega/core";
import { STUDIO_MODEL_CALL_EVENT_KIND, type StudioRunStatus, type StudioTraceSpan } from "@omega/studio-protocol";
import { settleTraceSpans, toolSpanId, type TracedSpan, type TraceToolWait } from "./trace-liveness.js";

type Status = StudioTraceSpan["status"];
/** One attempt: the key the executor wrote (null in a trace written before attempts were named) and its root run id. */
interface Attempt { readonly key: string | null; readonly root: unknown; readonly index: number }

/**
 * The run's spans from its trace events, settled against `runStatus` (the run's status in Studio's run index) and
 * `toolWaits` (its tool calls waiting for a person's decision).
 */
export function traceSpans(
  runId: string, events: readonly TraceEvent[], runStatus: StudioRunStatus, toolWaits: readonly TraceToolWait[] = []
): StudioTraceSpan[] {
  const spans: TracedSpan[] = [];
  let run: TracedSpan | undefined;
  let attempt: Attempt | undefined;
  const openSteps = new Map<string, TracedSpan>();
  const openTools = new Map<string, TracedSpan>();
  let stepCount = 0;
  // The run's lifecycle is its current attempt's root workflow run; any other run id under that attempt is nested.
  const isRoot = (data: Record<string, unknown>) => attempt !== undefined && attemptKey(data) === attempt.key && data.workflowRunId === attempt.root;
  const add = (span: StudioTraceSpan): TracedSpan => {
    const traced = { span, attempt: attempt?.index ?? 0 };
    spans.push(traced);
    return traced;
  };
  const close = (open: TracedSpan, at: string, status: Status, detail?: string | null) => {
    open.span = { ...open.span, endedAt: at, status, ...(detail === undefined ? {} : { detail }) };
  };
  const reopen = (open: TracedSpan) => { open.span = { ...open.span, endedAt: null, status: "running", detail: null }; };
  const stepOf = (nodeId: string | null) => (nodeId === null ? undefined : openSteps.get(nodeId));
  const toolSpan = (callId: string, data: Record<string, unknown>, nodeId: string | null, at: string) =>
    span(toolSpanId(attempt?.index ?? 0, callId), "tool", String(data.toolName ?? "tool"), nodeId, stepOf(nodeId)?.span.id ?? null, at);
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    const nodeId = typeof data.nodeId === "string" ? data.nodeId : null;
    const at = event.timestamp;
    switch (event.kind as string) {
      case "workflow.started": {
        if (attempt !== undefined && attemptKey(data) === attempt.key) break; // A nested workflow (or a repeat): not the run's.
        if (attempt !== undefined) endAttempt(spans, attempt.index);
        openSteps.clear();
        openTools.clear();
        attempt = { key: attemptKey(data), root: data.workflowRunId, index: (attempt?.index ?? -1) + 1 };
        if (run === undefined) run = add(span(`run:${runId}`, "run", runId, null, null, at));
        else reopen(run);
        break;
      }
      case "workflow.finished": if (run !== undefined && isRoot(data)) close(run, at, "succeeded"); break;
      case "workflow.failed": if (run !== undefined && isRoot(data)) close(run, at, "failed", text(data.error)); break;
      case "workflow.waiting": if (run !== undefined && isRoot(data)) close(run, at, "waiting"); break;
      case "workflow.step.started": {
        if (nodeId === null) break;
        // A decision or a Continue that goes on without a start of its own: the run is open again.
        if (run !== undefined && run.span.endedAt !== null) reopen(run);
        stepCount += 1;
        openSteps.set(nodeId, add(span(`step:${nodeId}:${stepCount}`, "step", nodeId, nodeId, run?.span.id ?? null, at)));
        break;
      }
      case "workflow.step.finished":
      case "workflow.step.failed":
      case "workflow.step.waiting": {
        const step = stepOf(nodeId);
        if (step === undefined) break;
        const recordedStatus = Object.hasOwn(data, "status") ? data.status : undefined;
        const status: Status = event.kind === "workflow.step.failed" || recordedStatus === "failed" ? "failed"
          : event.kind === "workflow.step.waiting" || recordedStatus === "waiting" ? "waiting" : "succeeded";
        close(step, at, status, status === "failed" ? text(data.error) : null);
        openSteps.delete(nodeId!);
        break;
      }
      case STUDIO_MODEL_CALL_EVENT_KIND: {
        const started = typeof data.startedAt === "string" ? data.startedAt : at;
        const parent = Object.hasOwn(data, "parentToolCallId") && typeof data.parentToolCallId === "string" ? openTools.get(data.parentToolCallId) : undefined;
        const failed = Object.hasOwn(data, "status") && data.status === "failed";
        add({ ...span(String(data.callId ?? `model:${spans.length}`), "model", String(data.model ?? "model"), nodeId,
          parent?.span.id ?? stepOf(nodeId)?.span.id ?? null, started), endedAt: at, status: failed ? "failed" : "succeeded", detail: failed ? "Model request failed" : tokens(data) });
        break;
      }
      case "studio.tool.started": {
        const callId = String(data.callId ?? "");
        openTools.set(callId, add({ ...toolSpan(callId, data, nodeId, at), detail: typeof data.tag === "string" ? data.tag : null }));
        break;
      }
      case "studio.tool.finished": {
        const callId = String(data.callId ?? "");
        const open = openTools.get(callId);
        openTools.delete(callId);
        const status: Status = data.ran === false ? "not-run" : data.ok === true ? "succeeded" : "failed";
        if (open !== undefined) { close(open, at, status, status === "succeeded" ? open.span.detail : text(data.error)); break; }
        add({ ...toolSpan(callId, data, nodeId, at), endedAt: at, status, detail: text(data.error) });
        break;
      }
      default: break;
    }
  }
  // A call of the live attempt decided and already running has its own span: it no longer waits (a decision can
  // land between reading the waits and reading the trace).
  const begun = new Set(spans.filter((traced) => traced.span.kind === "tool").map((traced) => traced.span.id));
  const waits = toolWaits.filter((wait) => !begun.has(toolSpanId(attempt?.index ?? 0, wait.callId)));
  return settleTraceSpans(spans, { run, lastAttempt: attempt?.index, runStatus, toolWaits: waits });
}

/** A later attempt started: what the ended attempt left open never recorded an end, and its waits are over. */
function endAttempt(spans: readonly TracedSpan[], index: number): void {
  for (const traced of spans) {
    if (traced.attempt !== index || traced.span.kind === "run") continue;
    if (traced.span.status === "running" && traced.span.endedAt === null) traced.span = { ...traced.span, status: "interrupted" };
    else if (traced.span.status === "waiting") traced.span = { ...traced.span, status: "waited" };
  }
}

function attemptKey(data: Record<string, unknown>): string | null {
  return typeof data.attempt === "string" && data.attempt !== "" ? data.attempt : null;
}

function span(id: string, kind: StudioTraceSpan["kind"], name: string, nodeId: string | null, parentId: string | null, at: string): StudioTraceSpan {
  return { id, kind, name, nodeId, parentId, startedAt: at, endedAt: null, status: "running", detail: null };
}

/** A model span's tokens in words, thinking named when the model reported it (it is billed, like the answer's). */
function tokens(data: Record<string, unknown>): string {
  const input = typeof data.inputTokens === "number" ? data.inputTokens : null;
  const output = typeof data.outputTokens === "number" ? data.outputTokens : null;
  const thinking = typeof data.reasoningTokens === "number" && data.reasoningTokens > 0 ? ` · ${data.reasoningTokens} thinking` : "";
  return input === null && output === null ? "tokens unavailable" : `${input ?? "?"} in · ${output ?? "?"} out${thinking} tokens`;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? textStart(value, 300) : null;
}
import { textStart } from "../whole-text.js";
