// A run's totals (lane L3), on hand-written event logs whose answers are worked out by hand: wall time is agent time
// plus a person's time plus idle time, exactly; steps that ran side by side are not added up; a wait for a person is
// never agent time; and calls, tokens and cost of the step rows add up to the run's, in whole picodollars.

import type { JsonObject } from "@omega/core";
import { STUDIO_PICO_PER_USD, STUDIO_WORKER_EXIT_PREFIX, studioCostPico, type StudioModelCall } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { studioRunTotals, type StudioTotalsInput } from "./run-totals.js";

const T0 = Date.parse("2026-10-16T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
let seq = 0;
const ev = (ms: number, kind: string, fields: JsonObject = {}, root = "wr_1") => ({ seq: ++seq, event: { kind, timestamp: at(ms), workflowRunId: root, ...fields } });
const call = (nodeId: string, ms: number, model: string, usage: StudioModelCall["usage"], costUsd: number | null, root = "wr_1") => ev(ms, "studio.model.called", {
  nodeId, metadata: { modelCall: { callId: `c${seq}`, model, turn: 0, startedAt: at(ms - 100), durationMs: 100, usage: usage === null ? null : { ...usage }, costUsd, toolCalls: [], content: null } }
}, root);
const tool = (nodeId: string, ms: number, kind: "started" | "finished", callId: string) =>
  ev(ms, `studio.tool.${kind}`, { nodeId, metadata: { toolCall: { callId, toolName: "write_file", source: "model", tag: "writes" } } });
const totals = (events: StudioTotalsInput["events"], extra: Partial<StudioTotalsInput> = {}) => studioRunTotals({
  runId: "run_1", status: "succeeded", events, waits: [], now: T0 + 60_000, pricedNow: () => false, ...extra
});

describe("run totals: time", () => {
  it("a run with one approval: agent + waiting for you + idle = wall, and the wait is never agent time", () => {
    // Attempt 1 runs 0-2000 ms and waits from 2000 (the approval); a person decides at 5200; attempt 2 starts at 5210 and ends at 6100.
    const events = [
      ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "draft" }), ev(1900, "workflow.step.finished", { nodeId: "draft" }),
      ev(1950, "workflow.step.started", { nodeId: "approve" }), ev(2000, "workflow.step.waiting", { nodeId: "approve" }), ev(2000, "workflow.waiting"),
      ev(5210, "workflow.step.started", { nodeId: "approve" }, "wr_2"), ev(5300, "workflow.step.finished", { nodeId: "approve" }, "wr_2"),
      ev(5310, "workflow.step.started", { nodeId: "reply" }, "wr_2"), ev(6090, "workflow.step.finished", { nodeId: "reply" }, "wr_2"),
      ev(6100, "workflow.finished", {}, "wr_2")
    ];
    const result = totals(events, { waits: [{ since: at(2000), until: at(5200) }] });
    expect(result).toMatchObject({ wallMs: 6100, humanWaitMs: 3200, agentMs: 2890, idleMs: 10, waits: 1, live: false,
      startedAt: at(0), endedAt: at(6100) });
    expect(result.agentMs + result.humanWaitMs + result.idleMs).toBe(result.wallMs);
    expect(result.steps.map((step) => [step.nodeId, step.occurrence, step.status, step.agentMs])).toEqual([
      ["draft", 1, "succeeded", 1890], ["approve", 1, "waiting", 50], ["approve", 2, "succeeded", 90], ["reply", 1, "succeeded", 780]
    ]);
  });

  it("steps side by side count once (wall-clock), and a tool approval inside a step is the person's time", () => {
    const events = [
      ev(0, "workflow.started"), ev(0, "workflow.step.started", { nodeId: "data" }), ev(0, "workflow.step.started", { nodeId: "docs" }),
      tool("docs", 300, "started", "t1"), ev(1000, "workflow.step.finished", { nodeId: "data" }),
      // write_file asked a person at 400 and was approved at 2400, then ran to 2500.
      tool("docs", 2500, "finished", "t1"), ev(2600, "workflow.step.finished", { nodeId: "docs" }), ev(2700, "workflow.finished")
    ];
    const result = totals(events, { waits: [{ since: at(400), until: at(2400) }] });
    expect(result).toMatchObject({ wallMs: 2700, humanWaitMs: 2000, agentMs: 700, idleMs: 0, toolCalls: 1 });
    const docs = result.steps.find((step) => step.nodeId === "docs")!;
    expect([docs.agentMs, docs.humanWaitMs, docs.toolCalls]).toEqual([600, 2000, 1]);
  });

  it("a run that was cut off counts until the cut, not until its last event, and so does the step at work", () => {
    const events = [ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "slow" }), ev(300, "studio.tool.progress", { nodeId: "slow" })];
    const cut = totals(events, { status: "interrupted", cutAt: T0 + 13_000 });
    expect(cut).toMatchObject({ wallMs: 13_000, agentMs: 13_000, idleMs: 0, endedAt: at(13_000) });
    expect(cut.steps[0]).toMatchObject({ status: "interrupted", agentMs: 12_990 });
    expect(totals(events, { status: "interrupted" }).wallMs).toBe(300);
  });

  it("time between an interrupted attempt and its Continue is idle, not agent time", () => {
    const events = [
      ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "slow" }), ev(500, "studio.tool.progress", { nodeId: "slow" }),
      // omega dev stopped at about 500 ms; Continue at 20 s re-runs the step.
      ev(20_000, "workflow.step.started", { nodeId: "slow" }, "wr_2"), ev(20_400, "workflow.step.finished", { nodeId: "slow" }, "wr_2"),
      ev(20_500, "workflow.finished", {}, "wr_2")
    ];
    const result = totals(events);
    expect(result).toMatchObject({ wallMs: 20_500, agentMs: 1000, humanWaitMs: 0, idleMs: 19_500 });
    expect(result.steps.map((step) => [step.occurrence, step.status, step.endedAt, step.agentMs])).toEqual([[1, "interrupted", null, 490], [2, "succeeded", at(20_400), 400]]);
  });

  it("a step its worker's exit failed (omega dev stopped) is Interrupted, never Failed; a step's own failure stays Failed", () => {
    const exited = `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}4811) stopped with omega dev; the run is interrupted and Continue finishes it from its last checkpoint.`;
    const events = [
      ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "draft" }),
      ev(400, "workflow.step.failed", { nodeId: "draft", step: { status: "failed", error: exited } }),
      ev(20_000, "workflow.step.started", { nodeId: "draft" }, "wr_2"),
      ev(20_300, "workflow.step.failed", { nodeId: "draft", step: { status: "failed", error: "The CRM did not answer." } }, "wr_2")
    ];
    expect(totals(events, { status: "failed" }).steps.map((step) => [step.occurrence, step.status])).toEqual([[1, "interrupted"], [2, "failed"]]);
  });

  it("while a run waits for a person its time runs to now, the wait grows with it, and it has no end yet", () => {
    const events = [ev(0, "workflow.started"), ev(5, "workflow.step.started", { nodeId: "assist" }), tool("assist", 300, "started", "t0")];
    const result = totals(events, { status: "waiting", now: T0 + 10_000, waits: [{ since: at(1000), until: null, nodeId: "assist" }] });
    expect(result).toMatchObject({ live: true, endedAt: null, wallMs: 10_000, humanWaitMs: 9000, agentMs: 1000, idleMs: 0 });
    // The step a tool approval waits in says `waiting`, as the run does (it never recorded workflow.step.waiting).
    expect(result.steps[0]).toMatchObject({ status: "waiting", endedAt: null, agentMs: 995, humanWaitMs: 9000 });
  });

  it("only the step with the open wait says waiting: a step beside it still runs, and a decided wait leaves its step running", () => {
    const events = [
      ev(0, "workflow.started"), ev(5, "workflow.step.started", { nodeId: "assist" }), ev(6, "workflow.step.started", { nodeId: "lookup" }),
      ev(7, "workflow.step.started", { nodeId: "notes" })
    ];
    const result = totals(events, {
      status: "waiting", now: T0 + 10_000,
      waits: [{ since: at(1000), until: null, nodeId: "assist" }, { since: at(100), until: at(200), nodeId: "notes" }]
    });
    expect(result.steps.map((step) => [step.nodeId, step.status])).toEqual([["assist", "waiting"], ["lookup", "running"], ["notes", "running"]]);
  });

  it("a run with no events yet has all zeros", () => {
    expect(totals([], { status: "running" })).toMatchObject({ wallMs: 0, agentMs: 0, startedAt: null, endedAt: null, steps: [], models: [] });
  });
});

describe("run totals: calls, tokens and cost", () => {
  const flash = "vertex:gemini-3.5-flash";
  const usage = (input: number, output: number, total = input + output, reasoning?: number) =>
    ({ inputTokens: input, outputTokens: output, ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }), totalTokens: total });
  const events = [
    ev(0, "workflow.started"), ev(1, "workflow.step.started", { nodeId: "draft" }),
    // Costs as recorded (vertex flash at $1.50/$9 per million): 210 in + 50 generated (35 out, 15 reasoning) = $0.000765.
    call("draft", 1000, flash, usage(210, 35, 260, 15), 0.000_765),
    ev(1100, "workflow.step.finished", { nodeId: "draft" }), ev(1101, "workflow.step.started", { nodeId: "reply" }),
    call("reply", 1700, flash, usage(400, 156), 0.002_004), // 400 × 1.5 + 156 × 9 = 2004 µ$
    call("reply", 1800, "openai:gpt-x", usage(10, 2), null),
    call("reply", 1900, flash, null, null), ev(2000, "workflow.step.finished", { nodeId: "reply" }), ev(2001, "workflow.finished")
  ];

  it("the step rows add up to the run exactly: calls, tokens, priced calls and picodollars", () => {
    const result = totals(events, { pricedNow: (model) => model === flash });
    expect(result).toMatchObject({
      modelCalls: 4, models: [flash, "openai:gpt-x"], tokens: { input: 620, output: 193, reasoning: 15, total: 828, reportedCalls: 3 }
    });
    // Every call named its parts, so the parts add up to the total, and the cost is worked out from them.
    expect(result.tokens.input + result.tokens.output + result.tokens.reasoning).toBe(result.tokens.total);
    expect(result.cost.pricedCalls).toBe(2);
    expect(studioCostPico(result.cost.usd!)).toBe(studioCostPico(0.000_765) + studioCostPico(0.002_004));
    const rows = result.steps;
    expect(rows.reduce((sum, row) => sum + row.modelCalls, 0)).toBe(result.modelCalls);
    expect(rows.reduce((sum, row) => sum + row.tokens.total, 0)).toBe(result.tokens.total);
    expect(rows.reduce((sum, row) => sum + row.tokens.reasoning, 0)).toBe(result.tokens.reasoning);
    expect(rows.map((row) => row.tokens.input + row.tokens.output + row.tokens.reasoning)).toEqual(rows.map((row) => row.tokens.total));
    expect(rows.reduce((sum, row) => sum + row.tokens.reportedCalls, 0)).toBe(result.tokens.reportedCalls);
    expect(rows.reduce((sum, row) => sum + studioCostPico(row.cost.usd ?? 0), 0)).toBe(studioCostPico(result.cost.usd!));
    expect(rows.reduce((sum, row) => sum + studioCostPico(row.cost.usd ?? 0), 0) / STUDIO_PICO_PER_USD).toBe(result.cost.usd);
  });

  it("says which calls are unpriced and why: no price when recorded (and whether there is one now), or no token counts", () => {
    const result = totals(events, { pricedNow: (model) => model === flash });
    expect(result.cost.unpriced).toEqual([
      { model: "openai:gpt-x", calls: 1, reason: "no-price", pricedNow: false },
      { model: flash, calls: 1, reason: "no-usage", pricedNow: true }
    ]);
    expect(totals([ev(0, "workflow.started"), call("n", 10, "fn-model", null, null)]).cost).toEqual({
      usd: null, pricedCalls: 0, unpriced: [{ model: "fn-model", calls: 1, reason: "no-usage", pricedNow: false }]
    });
  });

  // Before S2-TRACE fix round 2 such a call got a step row of its own, never started and "interrupted" on a run that
  // succeeded: a step the run never had (the verifier's finding 1). It counts in the run, once, and makes no row.
  it("a call no step of this turn made counts in the run, once, and no step row is made up for it", () => {
    const result = totals([ev(0, "workflow.started"), call("never-started", 50, flash, usage(1, 1), 0.000_01), ev(60, "workflow.finished")]);
    expect(result.steps).toEqual([]);
    expect(result).toMatchObject({ modelCalls: 1, tokens: { total: 2 }, cost: { pricedCalls: 1 } });
  });
});

describe("run totals: a turn that runs child workflows", () => {
  const flash = "vertex:gemini-3.5-flash";
  const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
  /** A child run's start as Studio stores it (stream/modes/subgraph-tap.ts): its `workflow.started`, naming its parent. */
  const childStarted = (ms: number, child: string, parentRun: string, parentNode: string, ns: string[]) => ev(ms, "studio.subgraph", {
    metadata: { ns, event: { kind: "workflow.started", timestamp: at(ms), workflowRunId: child, parentWorkflowRunId: parentRun, parentNodeId: parentNode } }
  });
  const childTool = (ms: number, child: string, nodeId: string, kind: "started" | "finished", callId: string) =>
    ev(ms, `studio.tool.${kind}`, { nodeId, metadata: { toolCall: { callId, toolName: "echo_env", source: "node", tag: "read-only" } } }, child);

  it("a child's and a grandchild's calls count in the step that ran the child, even beside another open step and with node ids the turn uses too", () => {
    const events = [
      ev(0, "workflow.started"), ev(1, "workflow.step.started", { nodeId: "input" }), ev(2, "workflow.step.finished", { nodeId: "input" }),
      ev(3, "workflow.step.started", { nodeId: "research" }), ev(3, "workflow.step.started", { nodeId: "notes" }),
      childStarted(4, "wr_child", "wr_1", "research", ["research"]),
      childTool(5, "wr_child", "echo", "started", "t1"), childTool(6, "wr_child", "echo", "finished", "t1"),
      childStarted(7, "wr_grand", "wr_child", "deep", ["research", "deep"]),
      // The grandchild's agent step is named `final`, as the turn's own last step is.
      call("final", 20, flash, usage, 0.000_1, "wr_grand"),
      ev(30, "workflow.step.finished", { nodeId: "notes" }), ev(40, "workflow.step.finished", { nodeId: "research" }),
      ev(41, "workflow.step.started", { nodeId: "final" }), ev(42, "workflow.step.finished", { nodeId: "final" }), ev(43, "workflow.finished")
    ];
    const result = totals(events);
    expect(result.steps.map((row) => [row.nodeId, row.status, row.modelCalls, row.toolCalls])).toEqual([
      ["input", "succeeded", 0, 0], ["research", "succeeded", 1, 1], ["notes", "succeeded", 0, 0], ["final", "succeeded", 0, 0]
    ]);
    expect(result).toMatchObject({ modelCalls: 1, toolCalls: 1, wallMs: 43 });
  });

  it("a child whose start was not stored: its calls count in the only step open at this level, and in no step when several are open", () => {
    const one = [
      ev(0, "workflow.started"), ev(3, "workflow.step.started", { nodeId: "research" }),
      childTool(5, "wr_child", "echo", "started", "t1"), childTool(6, "wr_child", "echo", "finished", "t1"),
      ev(40, "workflow.step.finished", { nodeId: "research" }), ev(43, "workflow.finished")
    ];
    expect(totals(one).steps.map((row) => [row.nodeId, row.toolCalls])).toEqual([["research", 1]]);
    const two = [
      ev(0, "workflow.started"), ev(3, "workflow.step.started", { nodeId: "left" }), ev(3, "workflow.step.started", { nodeId: "right" }),
      call("ask", 20, flash, usage, 0.000_1, "wr_unknown_child"),
      ev(40, "workflow.step.finished", { nodeId: "left" }), ev(40, "workflow.step.finished", { nodeId: "right" }), ev(43, "workflow.finished")
    ];
    const result = totals(two);
    expect(result.steps.map((row) => [row.nodeId, row.modelCalls])).toEqual([["left", 0], ["right", 0]]);
    expect(result.modelCalls).toBe(1);
  });
});
