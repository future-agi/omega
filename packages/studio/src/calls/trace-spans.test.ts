// A run's trace events as spans (pure): steps nest under the run, calls under their step; a nested workflow's own
// start and end never close the run; a call that never ran is a span that did not run. The run's span says the
// run's status as the header shows it (Studio's run index, and a tool call waiting for a person); a later attempt (a
// Continue, a decision's resume) ends the one before it, whose open spans are interrupted and whose waits are over;
// nothing says running unless the run is running.
import { describe, expect, it } from "vitest";
import type { TraceEvent } from "@omega/core";
import type { StudioTraceSpan } from "@omega/studio-protocol";
import type { TraceToolWait } from "./trace-liveness.js";
import { traceSpans } from "./trace-spans.js";

let clock = 0;
const at = () => new Date(Date.UTC(2026, 9, 13, 12, 0, 0, (clock += 10))).toISOString();
const event = (kind: string, data: Record<string, unknown> = {}): TraceEvent =>
  ({ id: `e${clock}`, traceId: "t", runId: "run_1", kind: kind as TraceEvent["kind"], timestamp: at(),
    data: { workflowRunId: "root", attempt: "a1", ...data } as never });
/** The events of attempt `attempt` under its root workflow run id `root`. */
const by = (attempt: string, root: string) => (kind: string, data: Record<string, unknown> = {}) => event(kind, { attempt, workflowRunId: root, ...data });
const rows = (spans: readonly StudioTraceSpan[]) => spans.map((span) => [span.kind, span.name, span.status, span.endedAt === null ? "open" : "closed"]);
const running = (spans: readonly StudioTraceSpan[]) => spans.filter((span) => span.status === "running");

describe("trace spans", () => {
  it("nest steps and calls, keep a nested workflow's lifecycle off the run, reopen the run when it goes on", () => {
    const spans = traceSpans("run_1", [
      event("workflow.started"),
      event("workflow.step.started", { nodeId: "child" }),
      event("workflow.started", { workflowRunId: "nested" }),
      event("workflow.finished", { workflowRunId: "nested" }),
      event("workflow.step.finished", { nodeId: "child", status: "succeeded" }),
      event("workflow.step.started", { nodeId: "assist" }),
      event("studio.model.called", { nodeId: "assist", callId: "m1", model: "fn", inputTokens: 3, outputTokens: 1 }),
      event("studio.tool.finished", { nodeId: "assist", callId: "c1", toolName: "write_file", ok: false, ran: false, error: "Rejected: no" }),
      event("workflow.step.waiting", { nodeId: "assist" }),
      event("workflow.waiting"),
      event("workflow.step.started", { nodeId: "final" }),
      event("workflow.step.finished", { nodeId: "final", status: "succeeded" }),
      event("workflow.finished")
    ], "succeeded");
    // The run finished: the wait at assist is over (`waited`, not `waiting`, which would say it still waits).
    expect(spans.map((span) => [span.kind, span.name, span.status, span.parentId])).toEqual([
      ["run", "run_1", "succeeded", null],
      ["step", "child", "succeeded", "run:run_1"],
      ["step", "assist", "waited", "run:run_1"],
      ["model", "fn", "succeeded", "step:assist:2"],
      ["tool", "write_file", "not-run", "step:assist:2"],
      ["step", "final", "succeeded", "run:run_1"]
    ]);
    expect(spans.find((span) => span.kind === "model")?.detail).toBe("3 in · 1 out tokens");
    expect(spans.find((span) => span.kind === "tool")?.detail).toBe("Rejected: no");
  });

  it("a thinking model's span names its thinking tokens, so its words add up to what it was billed for", () => {
    const spans = traceSpans("run_1", [
      event("workflow.started"), event("workflow.step.started", { nodeId: "reply" }),
      event("studio.model.called", { nodeId: "reply", callId: "m1", model: "vertex:gemini-3.5-flash", inputTokens: 46, outputTokens: 43, reasoningTokens: 439 }),
      event("workflow.step.finished", { nodeId: "reply", status: "succeeded" }), event("workflow.finished")
    ], "succeeded");
    expect(spans.find((span) => span.kind === "model")?.detail).toBe("46 in · 43 out · 439 thinking tokens");
  });

  const first = by("a1", "w1");
  const crashed = [
    first("workflow.started"),
    first("workflow.step.started", { nodeId: "input" }),
    first("workflow.step.finished", { nodeId: "input", status: "succeeded" }),
    first("workflow.step.started", { nodeId: "assist" }),
    first("studio.model.called", { nodeId: "assist", callId: "m1", model: "fn" }),
    first("studio.tool.started", { nodeId: "assist", callId: "c1", toolName: "write_file", tag: "destructive" })
  ];

  it("an interrupted run (its process died mid-step): the run says interrupted, what it left open says interrupted, nothing runs", () => {
    const spans = traceSpans("run_1", crashed, "interrupted");
    expect(rows(spans)).toEqual([
      ["run", "run_1", "interrupted", "open"], ["step", "input", "succeeded", "closed"], ["step", "assist", "interrupted", "open"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "interrupted", "open"]
    ]);
    expect(running(spans)).toEqual([]);
  });

  const second = by("a2", "w2");
  const continued = [...crashed, second("workflow.started"), second("workflow.step.started", { nodeId: "assist" })];

  it("Continue while it runs: the attempt that died stays interrupted, the new attempt's step runs, and so does the run", () => {
    const spans = traceSpans("run_1", continued, "running");
    expect(rows(spans)).toEqual([
      ["run", "run_1", "running", "open"], ["step", "input", "succeeded", "closed"], ["step", "assist", "interrupted", "open"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "interrupted", "open"], ["step", "assist", "running", "open"]
    ]);
  });

  it("Continue that succeeds under a new workflow run id: the run says succeeded and closes; nothing says running", () => {
    const finished = second("workflow.finished");
    const spans = traceSpans("run_1", [
      ...continued,
      second("studio.tool.started", { nodeId: "assist", callId: "c1", toolName: "write_file" }),
      second("studio.tool.finished", { nodeId: "assist", callId: "c1", toolName: "write_file", ok: true }),
      second("workflow.step.finished", { nodeId: "assist", status: "succeeded" }),
      finished
    ], "succeeded");
    expect(rows(spans)).toEqual([
      ["run", "run_1", "succeeded", "closed"], ["step", "input", "succeeded", "closed"], ["step", "assist", "interrupted", "open"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "interrupted", "open"], ["step", "assist", "succeeded", "closed"],
      ["tool", "write_file", "succeeded", "closed"]
    ]);
    expect(spans[0]!.endedAt).toBe(finished.timestamp);
    expect(running(spans)).toEqual([]);
  });

  // approval-pair: refund and discount wait together; approving discount resumes (refund waits again), approving refund ends it.
  const resumes = [
    first("workflow.started"),
    first("workflow.step.started", { nodeId: "refund" }), first("workflow.step.started", { nodeId: "discount" }),
    first("workflow.step.waiting", { nodeId: "refund" }), first("workflow.step.waiting", { nodeId: "discount" }),
    first("workflow.waiting"),
    second("workflow.started"),
    second("workflow.step.started", { nodeId: "refund" }), second("workflow.step.started", { nodeId: "discount" }),
    second("workflow.step.waiting", { nodeId: "refund" }), second("workflow.step.finished", { nodeId: "discount", status: "succeeded" }),
    second("workflow.waiting")
  ];

  it("a decision's resume: the waits it answered say waited, the one still open says waiting, and so does the run", () => {
    expect(rows(traceSpans("run_1", resumes, "waiting"))).toEqual([
      ["run", "run_1", "waiting", "closed"], ["step", "refund", "waited", "closed"], ["step", "discount", "waited", "closed"],
      ["step", "refund", "waiting", "closed"], ["step", "discount", "succeeded", "closed"]
    ]);
  });

  it("the last resume succeeds: the run says succeeded, every earlier wait says waited, none waits or runs", () => {
    const third = by("a3", "w3");
    const spans = traceSpans("run_1", [
      ...resumes, third("workflow.started"), third("workflow.step.started", { nodeId: "refund" }),
      third("workflow.step.finished", { nodeId: "refund", status: "succeeded" }), third("workflow.finished")
    ], "succeeded");
    expect(rows(spans)).toEqual([
      ["run", "run_1", "succeeded", "closed"], ["step", "refund", "waited", "closed"], ["step", "discount", "waited", "closed"],
      ["step", "refund", "waited", "closed"], ["step", "discount", "succeeded", "closed"], ["step", "refund", "succeeded", "closed"]
    ]);
    expect(spans.filter((span) => span.status === "running" || span.status === "waiting")).toEqual([]);
  });

  it("the run span says the run's status: cancelled (core reports failed), paused, and a wait cancelled before its decision", () => {
    const cancelled = traceSpans("run_1", [...crashed, first("workflow.step.failed", { nodeId: "assist", error: "cancelled" }),
      first("workflow.failed", { error: "The run was cancelled" })], "cancelled");
    expect(rows(cancelled)).toEqual([
      ["run", "run_1", "cancelled", "closed"], ["step", "input", "succeeded", "closed"], ["step", "assist", "failed", "closed"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "cancelled", "open"]
    ]);
    expect(cancelled[0]!.detail).toBe("The run was cancelled");
    const paused = [first("workflow.started"), first("workflow.step.started", { nodeId: "assist" }), first("workflow.step.waiting", { nodeId: "assist" }),
      first("workflow.waiting")];
    expect(rows(traceSpans("run_1", paused, "paused"))).toEqual([["run", "run_1", "paused", "closed"], ["step", "assist", "waiting", "closed"]]);
    expect(rows(traceSpans("run_1", paused, "cancelled"))).toEqual([["run", "run_1", "cancelled", "closed"], ["step", "assist", "waited", "closed"]]);
  });

  it("a trace written before attempts were named: a resume looks nested, yet the run's status still settles every span", () => {
    const legacy = (root: string) => (kind: string, data: Record<string, unknown> = {}) => event(kind, { attempt: undefined, workflowRunId: root, ...data });
    const one = legacy("w1");
    const two = legacy("w2");
    const spans = traceSpans("run_1", [
      one("workflow.started"), one("workflow.step.started", { nodeId: "assist" }),
      two("workflow.started"), two("workflow.step.started", { nodeId: "assist" }), two("workflow.step.finished", { nodeId: "assist", status: "succeeded" }),
      two("workflow.finished")
    ], "succeeded");
    expect(rows(spans)).toEqual([["run", "run_1", "succeeded", "open"], ["step", "assist", "interrupted", "open"], ["step", "assist", "succeeded", "closed"]]);
  });

  // support-tools: write_file waits for a person inside the live attempt (its interrupt is pending, the index says running).
  const asked = [
    first("workflow.started"),
    first("workflow.step.started", { nodeId: "input" }), first("workflow.step.finished", { nodeId: "input", status: "succeeded" }),
    first("workflow.step.started", { nodeId: "assist" }), first("workflow.step.started", { nodeId: "fetch" }),
    first("studio.model.called", { nodeId: "assist", callId: "m1", model: "fn" })
  ];
  const waitFor = (callId: string): TraceToolWait => ({ callId, toolName: "write_file", nodeId: "assist", tag: "destructive", since: at() });
  const ids = (spans: readonly StudioTraceSpan[]) => spans.map((span) => span.id);

  it("a tool call waiting for a person: the run, the step that asked and the call say waiting, still open, as the header does; " +
    "another branch still running says running", () => {
    const wait = waitFor("c1");
    const spans = traceSpans("run_1", [...asked, first("workflow.step.started", { nodeId: "later" })], "running", [wait]);
    expect(rows(spans)).toEqual([
      ["run", "run_1", "waiting", "open"], ["step", "input", "succeeded", "closed"], ["step", "assist", "waiting", "open"],
      ["step", "fetch", "running", "open"], ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "waiting", "open"],
      ["step", "later", "running", "open"]
    ]);
    const tool = spans.find((span) => span.kind === "tool")!;
    expect(tool).toMatchObject({ parentId: "step:assist:2", nodeId: "assist", startedAt: wait.since, detail: "destructive" });
    expect(new Set(ids(spans)).size).toBe(spans.length);
  });

  it("the waits settle with the run: none once the call began (decided between the reads), and none once the attempt stopped", () => {
    const begun = traceSpans("run_1", [...asked, first("studio.tool.started", { nodeId: "assist", callId: "c1", toolName: "write_file" })],
      "running", [waitFor("c1")]);
    expect(rows(begun).filter(([kind]) => kind !== "step")).toEqual([
      ["run", "run_1", "running", "open"], ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "running", "open"]
    ]);
    expect(begun.filter((span) => span.status === "waiting")).toEqual([]);
    for (const status of ["interrupted", "cancelled", "succeeded"] as const) {
      const stopped = traceSpans("run_1", asked, status, [waitFor("c1")]);
      expect(stopped[0]!.status).toBe(status);
      expect(stopped.filter((span) => span.status === "waiting" || span.status === "running" || span.kind === "tool")).toEqual([]);
    }
  });

  it("a call id a later attempt repeats (a deterministic model, after a Continue): each attempt's call is its own span, ids unique", () => {
    const spans = traceSpans("run_1", [...continued, second("studio.model.called", { nodeId: "assist", callId: "m2", model: "fn" })], "running",
      [waitFor("c1")]);
    expect(rows(spans)).toEqual([
      ["run", "run_1", "waiting", "open"], ["step", "input", "succeeded", "closed"], ["step", "assist", "interrupted", "open"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "interrupted", "open"], ["step", "assist", "waiting", "open"],
      ["model", "fn", "succeeded", "closed"], ["tool", "write_file", "waiting", "open"]
    ]);
    expect(new Set(ids(spans)).size).toBe(spans.length);
    expect(spans.at(-1)!.parentId).toBe(spans[5]!.id);
  });

  it("a run that runs while its trace has no start yet has no spans; a run whose trace lost its end says its status, still open", () => {
    expect(traceSpans("run_1", [], "running")).toEqual([]);
    const spans = traceSpans("run_1", [first("workflow.started"), first("workflow.step.started", { nodeId: "assist" })], "failed");
    expect(rows(spans)).toEqual([["run", "run_1", "failed", "open"], ["step", "assist", "interrupted", "open"]]);
  });
});
