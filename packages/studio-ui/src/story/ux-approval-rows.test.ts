// Approval rows read as what happened (release walk U1-F8, U1-F9): after Stop on a run that waits for an approval, the
// approval's own row keeps its node's name and says in its meta, whole, that its question was withdrawn when you
// stopped, when, and how long a person was asked (no separate "Withdrawn" row that reads like a step), so the turn's
// rows still add up to its "waiting for you"; the Timing view's wait and its details say the same words; a question an
// earlier stop withdrew (a save, Continue, then Stop) keeps its own row; after one approval the map counts the step once
// (the record that waited and the record of the run the decision resumed are one run), never ×2, and its card says the
// time the story's row says.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  STUDIO_CANCELLED_STEP_ERROR, type StudioInterrupt, type StudioRunStatus, type StudioTraceNode, type StudioTraceStep, type StudioTraceTree,
  type StudioTraceWait
} from "@omega/studio-protocol/client";
import { TraceDetails } from "../calls/TraceDetails.js";
import { traceTreeRows, waitWords } from "../calls/trace-rows.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { cardLook } from "../graph/card-look.js";
import { mapOverlay } from "../graph/map-overlay.js";
import { hasRepeats } from "../graph/MapModeToggle.js";
import { gedge, gnode, graphDoc, runView, step } from "../graph/map-test-runs.js";
import { seconds } from "../graph/node-times.js";
import { runFromView } from "../run/run-model.js";
import type { TurnTotals } from "../run/run-totals.js";
import { finishedCount, nodeTitle, stepCount, stepRows, type StepRow } from "./step-rows.js";
import { groupLine, groupWait, rowLook, StepsGroup } from "./StepsGroup.js";

// The records' clock (map-test-runs.ts's `step` starts superstep N at N seconds past it).
const T0 = Date.parse("2026-10-17T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
/** As the row says a time (StepsGroup's clock), so the test reads the same in every locale and time zone. */
const clock = (iso: string) => new Date(Date.parse(iso)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The walk's agent: User input → My Agent → Policy approval → Final output. */
const GRAPH = graphDoc([
  gnode("input", "input", { label: "User input" }), gnode("my-agent", "agent", { label: "My Agent" }),
  gnode("policy", "approval", { label: "Policy approval" }), gnode("final", "output", { label: "Final output" })
], [gedge("input", "my-agent"), gedge("my-agent", "policy"), gedge("policy", "final")]);
const title = (nodeId: string) => nodeTitle(GRAPH, nodeId);

/** Support tools: User input → Assist (an agent whose write_file asks first) → Final output. */
const TOOLS = graphDoc([gnode("input", "input"), gnode("assist", "agent", { label: "Assist" }), gnode("final", "output")],
  [gedge("input", "assist"), gedge("assist", "final")]);

const ask = (id: string, from: number, to: number, how: "withdrawn" | "approve", extra: Record<string, unknown> = {}): StudioInterrupt => ({
  id, runId: "run_1", threadId: "th_1", entryId: "my-agent", workflowId: "my-agent", kind: "approval", nodeId: "policy", label: null, key: id,
  checkpointId: "cp", reason: "Review the draft before external actions.", input: {}, answerSchema: null, breakpoint: null, tool: null,
  decisions: ["approve", "reject"], status: how === "approve" ? "resolved" : "withdrawn", createdAt: at(from), updatedAt: at(to), expiresAt: null,
  resolution: how === "approve" ? { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: at(to), receiptId: "rc" } : null,
  ...extra
}) as unknown as StudioInterrupt;
const writeFile = (id: string, from: number, to: number) => ask(id, from, to, "withdrawn", {
  kind: "tool", nodeId: "assist", label: "write_file", tool: { toolName: "write_file", callId: id, inputSchema: null, tag: "destructive", risk: null }
});

/** A step record that ended waiting for a person (the approval asked). */
const asked = (nodeId: string, kind: Parameters<typeof step>[1], superstep: number) => ({ ...step(nodeId, kind, superstep, null), status: "waiting", endedAt: null });
/** The record of an attempt a cancel aborted (core fails it with the cancel's own error), started at `from`. */
const aborted = (nodeId: string, kind: Parameters<typeof step>[1], superstep: number, from: number) =>
  step(nodeId, kind, superstep, undefined, { status: "failed", error: STUDIO_CANCELLED_STEP_ERROR, startedAt: at(from), endedAt: at(from + 500) });
const shape = (rows: readonly StepRow[]) => rows.map((row) => `${row.kind}:${row.title}:${row.status}`);

const total = (nodeId: string, occurrence: number, agentMs: number, status = "succeeded", humanWaitMs = 0) => ({
  nodeId, occurrence, status, startedAt: at(0), endedAt: at(1), agentMs, humanWaitMs, modelCalls: 0, toolCalls: 0,
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
});
const totalsOf = (steps: unknown[], extra: Record<string, unknown> = {}) =>
  ({ runId: "run_1", status: "succeeded", live: false, wallMs: 0, agentMs: 0, humanWaitMs: 0, idleMs: 0, steps, ...extra }) as unknown as TurnTotals;
const NONE = { step: undefined, nodeId: undefined };

// Stop while Policy approval waits: asked at +2.1 s, withdrawn by the Stop at +3.0 s (0.9 s a person was asked).
const STOPPED_STEPS = [step("input", "input", 0, "Summarize my week in three lines"), step("my-agent", "agent", 1, { content: "Echo" }), asked("policy", "approval", 2)];
const STOPPED_ASK = ask("ask_1", 2_100, 3_000, "withdrawn");
const STOPPED_TOTALS = totalsOf([total("input", 1, 0), total("my-agent", 1, 800), total("policy", 1, 400, "waiting", 900)],
  { status: "cancelled", wallMs: 3_000, agentMs: 1_200, humanWaitMs: 900 });
const stoppedRows = (totals: TurnTotals | undefined, view = runView("cancelled", STOPPED_STEPS, [])) =>
  stepRows({ view, status: "cancelled", graph: GRAPH, totals, decisions: [STOPPED_ASK] });

/** The steps group as the page draws it (server-side, so no call is read), and the markup of the row of `nodeId`. */
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const drawn = (rows: readonly StepRow[], totals: TurnTotals | undefined) => renderToStaticMarkup(createElement(ConnectionProvider, {
  connection,
  children: createElement(StepsGroup, {
    runId: "run_1", agent: "My Agent Workflow", rows, totals, view: undefined, running: false, cancelled: true, level: "answers", changed: "cancelled",
    selectedNodeId: undefined, onSelectNode: () => undefined
  })
}));
const rowOf = (html: string, nodeId: string, kind = "step") => html.split("<li ").find((part) => part.includes(`data-step-node="${nodeId}"`) && part.includes(`data-kind="${kind}"`));

/** The person's time the rows say: each wait row's, and on a step row the question a Stop withdrew under it. */
const personMs = (rows: readonly StepRow[]) => rows.reduce((sum, row) => sum + ((row.kind === "wait" ? row.durationMs : row.waitedMs) ?? 0), 0);

// The Timing view's nodes, as the server's trace tree says them.
const NO_COST = { usd: null, pricedCalls: 0, unpriced: [] };
const NO_TOKENS = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const traced = (nodeId: string, occurrence: number, from: number, took: number, status: StudioTraceStep["status"]): StudioTraceStep => ({
  kind: "step", id: `step:${nodeId}:${occurrence}`, parentId: null, nodeId, occurrence, status, startedAt: at(from), endedAt: status === "waiting" ? null : at(from + took),
  offsetMs: from, durationMs: took, nodeKind: null, input: null, output: null, error: null, agentMs: took, humanWaitMs: 0, modelCalls: 0, toolCalls: 0,
  tokens: NO_TOKENS, cost: NO_COST
});
const waited = (id: string, nodeId: string, from: number, to: number, extra: Partial<StudioTraceWait> = {}): StudioTraceWait => ({
  kind: "wait", id: `wait:${id}`, parentId: null, nodeId, occurrence: 1, status: "waited", startedAt: at(from), endedAt: at(to), offsetMs: from,
  durationMs: to - from, waitKind: "approval", label: null, decision: null, withdrawn: true, ...extra
});
const treeOf = (status: StudioRunStatus, nodes: StudioTraceNode[]): StudioTraceTree => ({
  runId: "run_1", status, live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(6_000), wallMs: 6_000, agentMs: 1_200,
  humanWaitMs: 900, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens: NO_TOKENS, cost: NO_COST, nodes
});
/** What the Timing row of the wait `id` says, and what its details' Decision says once it is opened. */
const timing = (tree: StudioTraceTree, id: string, name: (nodeId: string) => string = title) => {
  // Who decided, as the run's interrupts say: the fixtures' decisions are made on this machine ("local").
  const actors = new Map(tree.nodes.flatMap((node) => (node.kind === "wait" ? [[node.id.slice("wait:".length), "local"] as const] : [])));
  const row = traceTreeRows(tree, name, actors).rows.find((item) => item.id === `wait:${id}`)!;
  const wait = tree.nodes.find((node): node is StudioTraceWait => node.kind === "wait" && node.id === `wait:${id}`)!;
  const details = renderToStaticMarkup(createElement(TraceDetails, { node: wait, tree, actions: {}, actors }));
  const decision = /data-testid="trace-decision"><dt>Decision<\/dt><dd>([^<]*)<\/dd>/.exec(details)?.[1];
  return { label: row.label, title: row.title, meta: row.meta, hatched: row.hatched, words: waitWords(wait, tree, actors), decision };
};

describe("approval rows read as what happened", () => {
  it("Stop on a waiting run: the approval row's title is its node name and its meta says withdrawn when you stopped with the time asked", () => {
    const want = ["step:My Agent:done", "step:Policy approval:cancelled"];
    // As recorded (and after a reload), and live: the page knows of the Stop before it reads the run again.
    const rows = stoppedRows(STOPPED_TOTALS);
    expect(shape(rows)).toEqual(want);
    expect(shape(stoppedRows(STOPPED_TOTALS, runView("waiting", STOPPED_STEPS, [])))).toEqual(want);
    expect(rows.filter((row) => row.kind === "wait")).toEqual([]);
    // Still the step's own row (its key, its node on the map, its Cancelled mark, its own time), carrying the question it stopped under.
    expect(rows[1]).toMatchObject({
      key: "step:policy:1", kind: "step", nodeId: "policy", title: "Policy approval", durationMs: 400, waitedMs: 900,
      decision: { word: "withdrawn when you stopped", about: null, withdrawn: true, interruptId: "ask_1", at: at(3_000) }
    });
    expect(rowLook(rows[1]!)).toEqual({ word: "Stopped", icon: "stop", tone: "muted" });
    expect([stepCount(rows), finishedCount(rows)]).toEqual([2, 1]);

    // As drawn: the name alone in the title (never cut into "Policy app…"), the words, when and the time asked in the meta,
    // which this row lets wrap (story.css); one status word for a screen reader and the tooltip.
    const row = rowOf(drawn(rows, STOPPED_TOTALS), "policy")!;
    expect(row).toContain('data-status="cancelled"');
    expect(row).toContain('data-decision="withdrawn"');
    expect(row).toContain('title="Policy approval: Stopped"');
    expect(row).toContain('<span class="sr-only">Stopped: </span><span class="step-title">Policy approval</span>');
    expect(row).toContain(`<span class="step-meta">withdrawn when you stopped · ${clock(at(3_000))} · 0.9 s waiting for you</span>`);
    expect(row).toContain('<span class="step-time">0.4 s</span>');

    // A tool call that asked first, inside an agent step the Stop aborted: the row keeps the agent's name, and its meta
    // names the tool whose approval was withdrawn, in place of the model line.
    const assist = stepRows({
      view: runView("cancelled", [step("input", "input", 0, null), aborted("assist", "agent", 1, 1_000)], []), status: "cancelled", graph: TOOLS,
      totals: undefined, decisions: [writeFile("ask_2", 1_200, 2_200)]
    });
    expect(shape(assist)).toEqual(["step:Assist:cancelled"]);
    expect(assist[0]).toMatchObject({ waitedMs: 1_000, decision: { word: "write_file withdrawn when you stopped", about: "write_file", withdrawn: true } });
    expect(rowOf(drawn(assist, undefined), "assist")).toContain(
      `<span class="step-title">Assist</span><span class="step-meta">write_file withdrawn when you stopped · ${clock(at(2_200))} · 1.0 s waiting for you</span>`);

    // A question withdrawn when the turn stopped and then asked again (Continue) is history: still a row of its own.
    const again = ask("ask_3", 5_000, 6_000, "approve");
    const resumed = [...STOPPED_STEPS, step("policy", "approval", 3, { approved: true }), step("final", "output", 4, "Echo")];
    expect(shape(stepRows({ view: runView("succeeded", resumed, []), graph: GRAPH, totals: undefined, decisions: [again, STOPPED_ASK] })))
      .toEqual(["step:My Agent:done", "wait:Withdrawn:done", "wait:Approved by you:done", "step:Policy approval:done"]);
  });

  it("the stopped turn's rows still account for the person's waiting time", () => {
    const rows = stoppedRows(STOPPED_TOTALS);
    // The rows say every millisecond of the turn's "waiting for you", and none of it is the step's own time.
    expect(personMs(rows)).toBe(STOPPED_TOTALS.humanWaitMs);
    expect(rows.find((row) => row.nodeId === "policy")?.durationMs).toBe(400);
    // The group line's figure is the one the row says.
    expect(groupLine("My Agent Workflow", rows, STOPPED_TOTALS, false, undefined, true)).toBe("My Agent Workflow started 2 steps · 1 finished · 1.2 s");
    expect(groupWait(STOPPED_TOTALS, false)).toBe("0.9 s waiting for you");
    expect(rowOf(drawn(rows, STOPPED_TOTALS), "policy")).toContain("· 0.9 s waiting for you</span>");
    // Before the server's totals are read, the question's own times say it (asked to withdrawn).
    expect(personMs(stoppedRows(undefined))).toBe(900);

    // A save while write_file waited (asked +1.2 s, withdrawn +3.0 s), Continue (Assist again from +5.0 s), it asks again
    // at +5.5 s and you Stop at +6.0 s: the first question keeps its row, the second is said on Assist's row; together they
    // are the turn's 2.3 s waiting for you.
    // The attempt the save cut never ended (the story leaves it out, as shownSteps does), so Assist's row reads the second.
    const totals = totalsOf([total("input", 1, 0), { ...total("assist", 1, 4, "interrupted"), endedAt: null }, total("assist", 2, 300, "failed")],
      { status: "cancelled", wallMs: 6_000, agentMs: 304, humanWaitMs: 2_300, idleMs: 1_000 });
    const both = stepRows({
      view: runView("cancelled", [step("input", "input", 0, null), aborted("assist", "agent", 1, 5_000)], []), status: "cancelled", graph: TOOLS, totals,
      decisions: [writeFile("ask_s", 1_200, 3_000), writeFile("ask_c", 5_500, 6_000)]
    });
    expect(both.map((row) => `${row.kind}:${row.title}:${row.durationMs}:${row.waitedMs}`))
      .toEqual(["wait:Withdrawn:1800:undefined", "step:Assist:300:500"]);
    expect(personMs(both)).toBe(totals.humanWaitMs);
  });

  it("a question an earlier stop withdrew keeps its own row: a save, Continue, then Stop before it asks again", () => {
    // The save withdrew write_file's question at +3.0 s; Continue ran Assist again from +5.0 s and you stopped it before
    // it asked again. The Stop withdrew nothing: the question's row says Withdrawn, and Assist's row is only Cancelled.
    const save = writeFile("ask_s", 1_200, 3_000);
    const rows = stepRows({
      view: runView("cancelled", [step("input", "input", 0, null), aborted("assist", "agent", 1, 5_000)], []), status: "cancelled", graph: TOOLS,
      totals: undefined, decisions: [save]
    });
    expect(shape(rows)).toEqual(["wait:Withdrawn:done", "step:Assist:cancelled"]);
    expect(rows[1]!.decision).toBeUndefined();
    expect(rows[1]!.waitedMs).toBeUndefined();
    expect(personMs(rows)).toBe(1_800);
    expect(drawn(rows, undefined)).not.toContain("withdrawn when you stopped");

    // The Timing view says the same: the wait is Withdrawn, on its row and in its details.
    const tools = (nodeId: string) => nodeTitle(TOOLS, nodeId);
    const tree = treeOf("cancelled", [traced("assist", 1, 1_000, 200, "interrupted"), waited("ask_s", "assist", 1_200, 3_000, { waitKind: "tool", label: "write_file" }),
      traced("assist", 2, 5_000, 300, "cancelled")]);
    expect(timing(tree, "ask_s", tools)).toMatchObject({ label: "Withdrawn", title: "Withdrawn", words: "Withdrawn", decision: "Withdrawn" });
    // Had the Stop withdrawn it (the attempt it cut is the one that asked), both say so.
    const cut = treeOf("cancelled", [traced("assist", 1, 1_000, 2_000, "cancelled"), waited("ask_s", "assist", 1_200, 3_000, { waitKind: "tool", label: "write_file" })]);
    expect(timing(cut, "ask_s", tools)).toMatchObject({ label: "Withdrawn when you stopped", decision: "Withdrawn when you stopped", meta: "write_file in Assist · 1.8 s" });
  });

  it("Timing row and its details say the same words", () => {
    const wait = waited("ask_1", "policy", 2_100, 3_000);
    const before = [traced("my-agent", 1, 1_000, 800, "succeeded")];
    // The approval's record still waited when the Stop came (the server's step status is "waiting"), or the cancel
    // aborted the step (a tool's wait in an agent step): the wait says what happened, on its row and in its details.
    for (const status of ["waiting", "cancelled"] as const) {
      const tree = treeOf("cancelled", [...before, traced("policy", 1, 2_000, 400, status), wait]);
      expect(timing(tree, "ask_1"), status).toEqual({
        label: "Withdrawn when you stopped", title: "Withdrawn when you stopped", meta: "Policy approval · 0.9 s", hatched: true,
        words: "Withdrawn when you stopped", decision: "Withdrawn when you stopped"
      });
    }
    // Not in a turn that went on, nor once the step ran again to an end (a Continue) before the turn was cancelled later.
    const went = treeOf("succeeded", [...before, traced("policy", 1, 2_000, 400, "waiting"), wait]);
    const ranAgain = treeOf("cancelled", [...before, traced("policy", 1, 2_000, 400, "waiting"), wait, traced("policy", 2, 4_000, 300, "succeeded"),
      traced("final", 1, 4_500, 100, "cancelled")]);
    for (const tree of [went, ranAgain]) {
      expect(timing(tree, "ask_1"), tree.status).toMatchObject({ label: "Withdrawn", title: "Withdrawn", words: "Withdrawn", decision: "Withdrawn" });
    }
    // A decided wait reads as before, in both places.
    const approved = treeOf("cancelled", [...before, traced("policy", 1, 2_000, 400, "cancelled"), waited("ask_1", "policy", 2_100, 3_000, { withdrawn: false, decision: "approve" })]);
    expect(timing(approved, "ask_1")).toMatchObject({ label: "Approved by you", decision: "Approved by you" });
  });

  it("one approval counts as one run on the map", () => {
    const approved = [step("input", "input", 0, "Summarize my week in three lines"), step("my-agent", "agent", 1, { content: "Echo" }),
      asked("policy", "approval", 2), step("policy", "approval", 3, { approved: true }), step("final", "output", 4, "Echo")];
    // The server numbers both records: the one that waited (0.4 s) and the run the approval resumed (1.2 s).
    const totals = totalsOf([total("input", 1, 0), total("my-agent", 1, 2_900), total("policy", 1, 400, "waiting"), total("policy", 2, 1_200), total("final", 1, 0)]);
    const run = runFromView(runView("succeeded", approved, []));
    const overlay = mapOverlay({ run, graph: GRAPH, selection: NONE, totals });
    const card = overlay.cards?.get("policy");
    expect(card?.runs).toBeUndefined();
    expect(overlay.repeats?.has("policy")).toBe(false);
    // Nothing ran twice: the map head offers no Aggregated | Expanded.
    expect(hasRepeats(overlay.repeats)).toBe(false);
    expect(cardLook({ node: GRAPH.nodes[2]!, graph: GRAPH, status: overlay.statuses?.policy, facts: card! })).toMatchObject({ repeat: undefined, time: "1.2 s" });
    // The card's time is the one the story's row says (the run the approval resumed), and the story shows one step.
    const rows = stepRows({ view: run.view, status: "succeeded", graph: GRAPH, totals, decisions: [ask("ask_1", 2_100, 3_500, "approve")] });
    expect(shape(rows)).toEqual(["step:My Agent:done", "wait:Approved by you:done", "step:Policy approval:done"]);
    expect(card?.time).toBe(seconds(rows.at(-1)!.durationMs!));

    // While it waits, it has run once.
    expect(mapOverlay({ run: runFromView(runView("waiting", approved.slice(0, 3), [])), graph: GRAPH, selection: NONE, totals }).cards?.get("policy")?.runs)
      .toBeUndefined();

    // Asked and approved twice (a loop's two passes) is two runs, each at the time of the run its approval resumed.
    const twice = runFromView(runView("succeeded", [step("input", "input", 0, null), asked("policy", "approval", 1), step("policy", "approval", 2, { approved: true }),
      asked("policy", "approval", 3), step("policy", "approval", 4, { approved: true }), step("final", "output", 5, null)], []));
    const twiceTotals = totalsOf([total("input", 1, 0), total("policy", 1, 400, "waiting"), total("policy", 2, 1_200), total("policy", 3, 300, "waiting"),
      total("policy", 4, 2_000), total("final", 1, 0)]);
    const both = mapOverlay({ run: twice, graph: GRAPH, selection: NONE, totals: twiceTotals });
    const runs = both.cards?.get("policy")?.runs;
    expect(runs?.count).toBe(2);
    expect(runs?.runs.map((item) => [item.label, item.time])).toEqual([["Run 1", "1.2 s"], ["Run 2", "2.0 s"]]);
    expect(runs?.total).toBe("3.2 s");
    expect(both.repeats?.get("policy")).toBe(2);
  });
});

describe("a question withdrawn when another was rejected", () => {
  const refund = ask("ask_refund", 1_000, 2_000, "approve", { nodeId: "refund", label: "Refund", resolution: { decision: "reject", reason: "no", answer: null, actor: "local", resolvedAt: at(2_000), receiptId: "r1" } });
  const discount = ask("ask_discount", 1_000, 2_100, "withdrawn", { nodeId: "discount", label: "Discount" });
  const graph = graphDoc([gnode("input", "input"), gnode("refund", "approval", { label: "Refund" }), gnode("discount", "approval", { label: "Discount" })], [gedge("input", "refund"), gedge("input", "discount")]);

  it("says plainly that it was cancelled when you rejected the other question, not just Withdrawn", () => {
    const rows = stepRows({ view: runView("failed", [], []), status: "failed", graph, totals: undefined, decisions: [refund, discount], live: undefined, executions: undefined } as never);
    const wait = rows.find((row) => row.kind === "wait" && row.decision?.interruptId === "ask_discount")!;
    expect(wait.title).toBe("Withdrawn: cancelled when you rejected Refund");
  });

  it("keeps plain Withdrawn when no question was rejected", () => {
    const rows = stepRows({ view: runView("cancelled", [], []), status: "cancelled", graph, totals: undefined, decisions: [discount], live: undefined, executions: undefined } as never);
    expect(rows.find((row) => row.kind === "wait")?.title).toBe("Withdrawn");
  });
});
