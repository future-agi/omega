// A run's trace spans settled against the run's status as every Studio view shows it: one concern, pure. Whether
// anything still runs is not in a trace (a process that dies writes nothing more), and a tool call waiting for a
// person writes nothing until it runs. So two records Studio keeps decide it, the same two the page's header reads:
// the run's status in Studio's run index, and the run's tool calls waiting for a decision (their pending interrupts).
// `studioShownRunStatus` combines them, and the run's own span says what it gives. While the run's attempt is live
// (the index says running) and a tool call of it waits, the step that asked says `waiting` and the call is a span of
// its own, `waiting` under that step. A step or call still open says `running` only while the run runs and only in
// its latest attempt; otherwise its end was never recorded and it says `interrupted` (`cancelled` when the run was
// cancelled). A wait says `waiting` only while the run can still be waiting at it (its latest attempt, the run
// running, waiting or paused); otherwise it says `waited`.

import { studioShownRunStatus, type StudioRunStatus, type StudioTraceSpan, type StudioTraceSpanStatus } from "@omega/studio-protocol";

/** A tool call's span id: a deterministic model can repeat a call id in a later attempt, so the attempt is part of it. */
export function toolSpanId(attempt: number, callId: string): string {
  return `tool:${attempt}:${callId}`;
}

/** A span as traceSpans builds it, with the index of the attempt whose events made it. */
export interface TracedSpan {
  span: StudioTraceSpan;
  readonly attempt: number;
}

/** A tool call of the run waiting for a person's decision: its pending `tool` interrupt. */
export interface TraceToolWait {
  readonly callId: string;
  readonly toolName: string;
  /** The node whose step asked for the call ("" when the interrupt names none). */
  readonly nodeId: string;
  readonly tag: string | null;
  /** When it began to wait. */
  readonly since: string;
}

export interface TraceSettlement {
  /** The run's own span; undefined when the trace has no start. */
  readonly run: TracedSpan | undefined;
  /** The run's latest attempt in the trace; undefined when none started. */
  readonly lastAttempt: number | undefined;
  /** The run's status in Studio's run index. */
  readonly runStatus: StudioRunStatus;
  /** The run's tool calls waiting for a decision that have not begun to run (no span of their own yet). */
  readonly toolWaits: readonly TraceToolWait[];
}

export function settleTraceSpans(spans: readonly TracedSpan[], settlement: TraceSettlement): StudioTraceSpan[] {
  const { run, lastAttempt, runStatus } = settlement;
  const runs = runStatus === "running";
  // A tool call waits only inside a live attempt: once the run stopped, its waits were withdrawn.
  const toolWaits = runs ? settlement.toolWaits : [];
  const shown = studioShownRunStatus(runStatus, toolWaits.length > 0);
  const mayWait = runs || runStatus === "waiting" || runStatus === "paused";
  const asking = new Set(toolWaits.map((wait) => wait.nodeId));
  const settled = spans.map((traced): StudioTraceSpan => {
    const span = traced.span;
    if (traced === run) return runs ? { ...span, status: runSpanStatus(shown), endedAt: null, detail: null } : { ...span, status: runSpanStatus(runStatus) };
    const latest = traced.attempt === lastAttempt;
    if (span.status === "running" && span.endedAt === null) {
      if (!(runs && latest)) return { ...span, status: runStatus === "cancelled" ? "cancelled" : "interrupted" };
      return span.kind === "step" && span.nodeId !== null && asking.has(span.nodeId) ? { ...span, status: "waiting" } : span;
    }
    if (span.status === "waiting" && !(mayWait && latest)) return { ...span, status: "waited" };
    return span;
  });
  for (const wait of toolWaits) {
    insertToolWait(settled, toolSpanId(lastAttempt ?? 0, wait.callId), wait, askingStep(spans, wait.nodeId, lastAttempt) ?? run?.span.id ?? null);
  }
  return settled;
}

/**
 * The run's own span for its shown status: a run still waiting for a slot (`queued`) has not run. Spans have no `refused`
 * status: a refused run's span ends `failed`, its step span carrying the refusal; the run's own status says `refused`.
 */
function runSpanStatus(status: StudioRunStatus | "waiting"): StudioTraceSpanStatus {
  return status === "queued" ? "not-run" : status === "refused" ? "failed" : status;
}

/** The open step of the latest attempt that asked for a call: the one the call waits under. */
function askingStep(spans: readonly TracedSpan[], nodeId: string, lastAttempt: number | undefined): string | undefined {
  const open = spans.filter(({ span, attempt }) => attempt === lastAttempt && span.kind === "step" && span.nodeId === nodeId && span.endedAt === null);
  return open.at(-1)?.span.id;
}

/** The waiting call as a span, placed after the last span that began before it waited (spans list in the order they began). */
function insertToolWait(spans: StudioTraceSpan[], id: string, wait: TraceToolWait, parentId: string | null): void {
  const span: StudioTraceSpan = {
    id, kind: "tool", name: wait.toolName, nodeId: wait.nodeId === "" ? null : wait.nodeId, parentId,
    startedAt: wait.since, endedAt: null, status: "waiting", detail: wait.tag
  };
  let index = spans.length;
  while (index > 0 && spans[index - 1]!.startedAt > wait.since) index -= 1;
  spans.splice(index, 0, span);
}
