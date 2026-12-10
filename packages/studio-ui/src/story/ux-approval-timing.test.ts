// Timing tells a stopped approval the way the story does (release follow-up to U1-F8, U1-F9): after Stop on a waiting
// approval, Timing's row of that step and its details say Cancelled (never "Waiting for you · no end recorded", and the
// person's time in it is what "A person took"); in a revise loop the question the Stop withdrew goes on the row of the
// pass it stopped, not before the first pass; two questions one Stop withdrew under one step are both said on its row
// (two calls of one tool as "×2"), with the person's time counted once; an agent step keeps its model and tokens beside
// the stop words, read in the order drawn; and one approval is one run in Timing too (the record that asked, "Asked
// you", and the run its decision resumed share one name, no "#2"), while a loop's second pass is #2. A question an
// earlier save withdrew stays its own row while the attempt the Stop cut is known only from the stream, and the Stop's
// own question is on the step's row from the moment of the Stop.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  STUDIO_CANCELLED_STEP_ERROR, type StudioInterrupt, type StudioNodeCall, type StudioRunStatus, type StudioTraceNode, type StudioTraceStep,
  type StudioTraceTree, type StudioTraceWait
} from "@omega/studio-protocol/client";
import { TraceDetails } from "../calls/TraceDetails.js";
import { stepStatus, stepWords, traceTreeRows } from "../calls/trace-rows.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { gedge, gnode, graphDoc, runView, step } from "../graph/map-test-runs.js";
import type { TurnTotals } from "../run/run-totals.js";
import { nodeTitle, stepRows, type StepRow } from "./step-rows.js";
import { StepRowView, stepRowLines } from "./StepsGroup.js";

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

/** A revise loop: User input → Draft reply → Policy approval → (revise) Draft reply, or → Final output. */
const LOOP = graphDoc([
  gnode("input", "input"), gnode("draft", "agent", { label: "Draft reply" }), gnode("policy", "approval", { label: "Policy approval" }), gnode("final", "output")
], [gedge("input", "draft"), gedge("draft", "policy"), gedge("policy", "draft", { label: "revise" }), gedge("policy", "final")]);
const loopTitle = (nodeId: string) => nodeTitle(LOOP, nodeId);

/** Support tools: User input → Assist (an agent whose write_file and delete_file ask first) → Final output. */
const TOOLS = graphDoc([gnode("input", "input"), gnode("assist", "agent", { label: "Assist" }), gnode("final", "output")],
  [gedge("input", "assist"), gedge("assist", "final")]);
const tools = (nodeId: string) => nodeTitle(TOOLS, nodeId);

const ask = (id: string, nodeId: string, from: number, to: number, how: "withdrawn" | "approve" | "reject", extra: Record<string, unknown> = {}): StudioInterrupt => ({
  id, runId: "run_1", threadId: "th_1", entryId: "e", workflowId: "e", kind: "approval", nodeId, label: null, key: id, checkpointId: "cp",
  reason: "Review the draft before external actions.", input: {}, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: how === "withdrawn" ? "withdrawn" : "resolved", createdAt: at(from), updatedAt: at(to), expiresAt: null,
  resolution: how === "withdrawn" ? null : { decision: how, reason: null, answer: null, actor: "local", resolvedAt: at(to), receiptId: "rc" },
  ...extra
}) as unknown as StudioInterrupt;
/** A tool call of Assist's that asked first, withdrawn with no decision. */
const toolAsk = (id: string, tool: string, from: number, to: number) => ask(id, "assist", from, to, "withdrawn", {
  kind: "tool", label: tool, tool: { toolName: tool, callId: id, inputSchema: null, tag: "destructive", risk: null }
});

type Kind = Parameters<typeof step>[1];
/** A step record that ended waiting for a person (the approval asked). */
const asked = (nodeId: string, kind: Kind, superstep: number) => ({ ...step(nodeId, kind, superstep, null), status: "waiting", endedAt: null });
/** The record of an attempt a cancel aborted (core fails it with the cancel's own error), started at `from`. */
const aborted = (nodeId: string, kind: Kind, superstep: number, from: number) =>
  step(nodeId, kind, superstep, undefined, { status: "failed", error: STUDIO_CANCELLED_STEP_ERROR, startedAt: at(from), endedAt: at(from + 500) });
const shape = (rows: readonly StepRow[]) => rows.map((row) => `${row.kind}:${row.title}:${row.status}`);

const NO_COST = { usd: null, pricedCalls: 0, unpriced: [] };
const NO_TOKENS = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const total = (nodeId: string, occurrence: number, agentMs: number, status = "succeeded", humanWaitMs = 0, tokens = NO_TOKENS) => ({
  nodeId, occurrence, status, startedAt: at(0), endedAt: at(1), agentMs, humanWaitMs, modelCalls: tokens.reportedCalls, toolCalls: 0, tokens, cost: NO_COST
});
const totalsOf = (steps: unknown[], extra: Record<string, unknown> = {}) =>
  ({ runId: "run_1", status: "succeeded", live: false, wallMs: 0, agentMs: 0, humanWaitMs: 0, idleMs: 0, steps, ...extra }) as unknown as TurnTotals;

// The Timing view's nodes, as the server's trace tree says them: a step that waited ends at its waiting event.
const traced = (nodeId: string, occurrence: number, from: number, took: number | null, status: StudioTraceStep["status"],
  extra: Partial<StudioTraceStep> = {}): StudioTraceStep => ({
  kind: "step", id: `step:${nodeId}:${occurrence}`, parentId: null, nodeId, occurrence, status, startedAt: at(from), endedAt: took === null ? null : at(from + took),
  offsetMs: from, durationMs: took, nodeKind: null, input: null, output: null, error: null, agentMs: took, humanWaitMs: 0, modelCalls: 0, toolCalls: 0,
  tokens: NO_TOKENS, cost: NO_COST, ...extra
});
const waited = (id: string, nodeId: string, from: number, to: number, extra: Partial<StudioTraceWait> = {}): StudioTraceWait => ({
  kind: "wait", id: `wait:${id}`, parentId: null, nodeId, occurrence: 1, status: "waited", startedAt: at(from), endedAt: at(to), offsetMs: from,
  durationMs: to - from, waitKind: "approval", label: null, decision: null, withdrawn: true, ...extra
});
const treeOf = (status: StudioRunStatus, nodes: StudioTraceNode[], extra: Partial<StudioTraceTree> = {}): StudioTraceTree => ({
  runId: "run_1", status, live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(7_000), wallMs: 7_000, agentMs: 1_200,
  humanWaitMs: 900, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens: NO_TOKENS, cost: NO_COST, nodes, ...extra
});
/** Who decided each of the tree's waits, as the run's interrupts say: the fixtures' decisions are made on this machine ("local"). */
const local = (tree: StudioTraceTree) => new Map(tree.nodes.flatMap((node) => (node.kind === "wait" ? [[node.id.slice("wait:".length), "local"] as const] : [])));
/** The Timing row of the node `id`. */
const timingRow = (tree: StudioTraceTree, id: string, name: (nodeId: string) => string = title) => traceTreeRows(tree, name, local(tree)).rows.find((row) => row.id === id)!;
/**
 * What the node `id`'s details say once its row is opened: a step's Status, a wait's Decision, how long it took, a
 * step's person's time (said "A person took", or "Waiting for you" while it still waits), and all of it as text.
 */
const details = (tree: StudioTraceTree, id: string) => {
  const node = tree.nodes.find((item) => item.id === id)!;
  const html = renderToStaticMarkup(createElement(TraceDetails, { node, tree, actions: {}, actors: local(tree) }));
  const fact = (term: string) => new RegExp(`<dt>${term}</dt><dd>([^<]*)</dd>`).exec(html)?.[1];
  return {
    status: fact("Status"), decision: fact("Decision"), took: fact("Took"), person: fact("A person took"), waiting: fact("Waiting for you"),
    text: html.replace(/<[^>]+>/g, " ")
  };
};

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

// Stop while Policy approval waits: its record began at +2.0 s and ended at its waiting event (+2.4 s); the question was
// asked at +2.1 s and the Stop withdrew it at +3.0 s.
const STOPPED_STEPS = [step("input", "input", 0, "Summarize my week in three lines"), step("my-agent", "agent", 1, { content: "Echo" }), asked("policy", "approval", 2)];
const BEFORE = traced("my-agent", 1, 1_000, 800, "succeeded");
const POLICY = traced("policy", 1, 2_000, 400, "waiting");

describe("Timing tells a stopped approval the way the story does", () => {
  it("Timing and its details say Cancelled for an approval step stopped while waiting", () => {
    // The server puts the person's time (asked +2.1 s, withdrawn +3.0 s) on the record that waited.
    const asking = { ...POLICY, humanWaitMs: 900 };
    const tree = treeOf("cancelled", [BEFORE, asking, waited("ask_1", "policy", 2_100, 3_000)]);
    const row = timingRow(tree, "step:policy:1");
    // Its row: its name, Cancelled, its own time; its bar is no longer a waiting one (data-status).
    expect([row.label, row.status, row.meta]).toEqual(["Policy approval", "cancelled", "Stopped · 0.4 s"]);
    // Its details: Cancelled, its own time, and the person's time as what a person took, never "Waiting for you".
    const said = details(tree, "step:policy:1");
    expect(said).toMatchObject({ status: "Stopped", took: "0.4 s", person: "0.9 s", waiting: undefined });
    expect(said.text).not.toContain("Waiting for you");
    expect([stepStatus(asking, tree), stepWords(asking, tree)]).toEqual(["cancelled", "Stopped"]);
    // Its question says what the Stop did, on its row and in its details.
    expect(timingRow(tree, "wait:ask_1").label).toBe("Withdrawn when you stopped");
    expect(details(tree, "wait:ask_1").decision).toBe("Withdrawn when you stopped");
    // With no end recorded for it, it still never says it waits for you.
    const open = treeOf("cancelled", [BEFORE, traced("policy", 1, 2_000, null, "waiting", { humanWaitMs: 900 }), waited("ask_1", "policy", 2_100, 3_000)]);
    const words = [timingRow(open, "step:policy:1").meta, details(open, "step:policy:1").text].join(" | ");
    expect(words).toMatch(/^Stopped/);
    expect(words).not.toContain("Waiting for you");
    expect(details(open, "step:policy:1")).toMatchObject({ status: "Stopped", person: "0.9 s" });

    // The story says the same of that step.
    const story = stepRows({ view: runView("cancelled", STOPPED_STEPS, []), status: "cancelled", graph: GRAPH, totals: undefined,
      decisions: [ask("ask_1", "policy", 2_100, 3_000, "withdrawn")] });
    expect(shape(story)).toEqual(["step:My Agent:done", "step:Policy approval:cancelled"]);
    // By the story's rule: a turn that failed around it, Cancelled; omega dev stopped under it, Interrupted; while it waits, it waits.
    expect(timingRow(treeOf("failed", [BEFORE, POLICY]), "step:policy:1").meta).toBe("Stopped · 0.4 s");
    expect(timingRow(treeOf("interrupted", [BEFORE, POLICY]), "step:policy:1").meta).toBe("Interrupted · 0.4 s");
    const live = treeOf("waiting", [BEFORE, { ...asking, endedAt: null }], { live: true, endedAt: null });
    expect(timingRow(live, "step:policy:1").meta).toBe("Waiting for you · still open");
    expect(details(live, "step:policy:1")).toMatchObject({ status: "Waiting for you", waiting: "0.9 s", person: undefined });
  });

  it("a stopped question in a revise loop lands on its own pass", () => {
    // Pass 1: Draft reply, then Policy approval asks (+2.1 s) and you reject it (+2.6 s), so it goes round to revise;
    // pass 2: Draft reply again, Policy approval asks again (+5.1 s), and you Stop (+6.0 s).
    const records = [step("input", "input", 0, null), step("draft", "agent", 1, { content: "v1" }), asked("policy", "approval", 2),
      step("policy", "approval", 3, { approved: false }), step("draft", "agent", 4, { content: "v2" }), asked("policy", "approval", 5)];
    const decisions = [ask("ask_2", "policy", 5_100, 6_000, "withdrawn"), ask("ask_1", "policy", 2_100, 2_600, "reject")];
    const rows = stepRows({ view: runView("cancelled", records, []), status: "cancelled", graph: LOOP, totals: undefined, decisions });
    // Pass 1's decision before pass 1; the Stop's question on pass 2's row, never a "Withdrawn" row before pass 1.
    expect(shape(rows)).toEqual([
      "step:Draft reply:done", "wait:Rejected by you:done", "step:Policy approval:done", "step:Draft reply:done", "step:Policy approval:cancelled"
    ]);
    expect(rows[2]!.decision).toBeUndefined();
    const second = rows.at(-1)!;
    expect(second).toMatchObject({ key: "step:policy:3", waitedMs: 900, decision: { word: "withdrawn when you stopped", interruptId: "ask_2", withdrawn: true, at: at(6_000) } });
    expect(stepRowLines(second, undefined, undefined).meta?.text).toBe(`withdrawn when you stopped · ${clock(at(6_000))} · 0.9 s waiting for you`);
    // The same when pass 1 was approved and the loop asked again.
    const approvedFirst = stepRows({ view: runView("cancelled", records, []), status: "cancelled", graph: LOOP, totals: undefined,
      decisions: [ask("ask_2", "policy", 5_100, 6_000, "withdrawn"), ask("ask_1", "policy", 2_100, 2_600, "approve")] });
    expect(shape(approvedFirst)).toEqual([
      "step:Draft reply:done", "wait:Approved by you:done", "step:Policy approval:done", "step:Draft reply:done", "step:Policy approval:cancelled"
    ]);
    expect(approvedFirst.at(-1)!.decision).toMatchObject({ word: "withdrawn when you stopped", interruptId: "ask_2" });

    // Timing: pass 1 is one run (the record that waited, then the run the rejection resumed), pass 2 is #2 and Cancelled,
    // and the Stop's question says so.
    const tree = treeOf("cancelled", [traced("draft", 1, 1_000, 500, "succeeded"), traced("policy", 1, 2_000, 100, "waiting"),
      waited("ask_1", "policy", 2_100, 2_600, { withdrawn: false, decision: "reject" }), traced("policy", 2, 3_000, 300, "succeeded"),
      traced("draft", 2, 4_000, 500, "succeeded"), traced("policy", 3, 5_000, 100, "waiting"), waited("ask_2", "policy", 5_100, 6_000)]);
    expect(traceTreeRows(tree, loopTitle, local(tree)).rows.filter((row) => row.kind !== "run").map((row) => `${row.label}: ${row.meta.split(" · ")[0]}`)).toEqual([
      "Draft reply: Done", "Policy approval: Asked you", "Rejected by you: Policy approval", "Policy approval: Done",
      "Draft reply #2: Done", "Policy approval #2: Stopped", "Withdrawn when you stopped: Policy approval"
    ]);
    expect(details(tree, "step:policy:3").status).toBe("Stopped");
    expect(details(tree, "wait:ask_2").decision).toBe("Withdrawn when you stopped");
    expect(details(tree, "wait:ask_1").decision).toBe("Rejected by you");
  });

  it("two questions withdrawn by one Stop are both on the step row with their times", () => {
    // Assist asked to run write_file (+1.2 s) and delete_file (+1.3 s); you stopped at +2.4 s, which withdrew both.
    const both = [toolAsk("ask_w", "write_file", 1_200, 2_400), toolAsk("ask_d", "delete_file", 1_300, 2_400)];
    const view = runView("cancelled", [step("input", "input", 0, null), aborted("assist", "agent", 1, 1_000)], []);
    const rows = stepRows({ view, status: "cancelled", graph: TOOLS, totals: undefined, decisions: both });
    // One row, Assist's: no "Withdrawn" row that reads like a step.
    expect(shape(rows)).toEqual(["step:Assist:cancelled"]);
    // The person's time is counted once where the two were asked together, as the turn's "waiting for you" counts it.
    expect(rows[0]).toMatchObject({
      waitedMs: 1_200, decision: { word: "write_file, delete_file withdrawn when you stopped", about: "write_file, delete_file", withdrawn: true, at: at(2_400) }
    });
    expect(stepRowLines(rows[0]!, undefined, undefined).meta?.text)
      .toBe(`write_file, delete_file withdrawn when you stopped · ${clock(at(2_400))} · 1.2 s waiting for you`);
    // Once the server's figures are read, its figure for the person's time in the step, and the step's own time apart.
    const totals = totalsOf([total("input", 1, 0), total("assist", 1, 300, "failed", 1_200)], { status: "cancelled", humanWaitMs: 1_200 });
    const read = stepRows({ view, status: "cancelled", graph: TOOLS, totals, decisions: both });
    expect(read.map((row) => [row.kind, row.durationMs, row.waitedMs])).toEqual([["step", 300, 1_200]]);
    // Two calls of one tool asked at once (two files written): both are told, never one.
    const files = [toolAsk("ask_a", "write_file", 1_200, 2_400), toolAsk("ask_b", "write_file", 1_250, 2_400)];
    const [two] = stepRows({ view, status: "cancelled", graph: TOOLS, totals: undefined, decisions: files });
    expect(stepRowLines(two!, undefined, undefined).meta?.text).toBe(`write_file ×2 withdrawn when you stopped · ${clock(at(2_400))} · 1.2 s waiting for you`);
    const [three] = stepRows({ view, status: "cancelled", graph: TOOLS, totals: undefined, decisions: [...files, toolAsk("ask_d", "delete_file", 1_300, 2_400)] });
    expect(three).toMatchObject({
      waitedMs: 1_200, decision: { word: "write_file ×2, delete_file withdrawn when you stopped", about: "write_file ×2, delete_file", withdrawn: true }
    });

    // Timing says both were withdrawn when you stopped, on their rows and in their details.
    const tree = treeOf("cancelled", [traced("assist", 1, 1_000, 1_400, "cancelled"),
      waited("ask_w", "assist", 1_200, 2_400, { waitKind: "tool", label: "write_file" }), waited("ask_d", "assist", 1_300, 2_400, { waitKind: "tool", label: "delete_file" })]);
    for (const id of ["ask_w", "ask_d"]) {
      expect([timingRow(tree, `wait:${id}`, tools).label, details(tree, `wait:${id}`).decision], id)
        .toEqual(["Withdrawn when you stopped", "Withdrawn when you stopped"]);
    }
  });

  it("an agent step keeps model and tokens next to the stop words", () => {
    const view = runView("cancelled", [step("input", "input", 0, null), aborted("assist", "agent", 1, 1_000)], []);
    const tokens = { input: 175, output: 35, reasoning: 0, total: 210, reportedCalls: 1 };
    const totals = totalsOf([total("input", 1, 0), total("assist", 1, 300, "failed", 1_000, tokens)], { status: "cancelled", humanWaitMs: 1_000 });
    const [row] = stepRows({ view, status: "cancelled", graph: TOOLS, totals, decisions: [toolAsk("ask_w", "write_file", 1_200, 2_200)] });
    const calls: StudioNodeCall[] = [{
      kind: "model", seq: 3, at: at(1_100), call: {
        callId: "model_call_1", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: at(1_050), durationMs: 50,
        usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 }, costUsd: null, toolCalls: [{ id: "ask_w", name: "write_file" }], content: null
      }
    }];
    const stop = `write_file withdrawn when you stopped · ${clock(at(2_200))} · 1.0 s waiting for you`;
    const model = "gemini-3.5-flash · 210 tok";
    expect(stepRowLines(row!, calls, totals)).toEqual({ meta: { text: stop, title: undefined }, model: { text: model, title: `vertex:${model}` } });
    // As drawn: its name, its model and tokens where an agent row says them, the stop words whole under them, then its
    // own time; a screen reader reads them in that order, the order they are drawn.
    const html = renderToStaticMarkup(createElement(ConnectionProvider, {
      connection,
      children: createElement(StepRowView, {
        row: row!, runId: "run_1", share: 0, calls, totals, view: undefined, level: "answers", selected: false, onSelectNode: () => undefined, repeated: false
      })
    }));
    expect(html).toContain('data-decision="withdrawn"');
    expect(html).toContain(`<span class="step-title">Assist</span><span class="step-model" title="vertex:${model}">${model}</span>` +
      `<span class="step-meta">${stop}</span><span class="step-time">0.3 s</span>`);
    // Before its calls are read it says the stop alone; an approval step says only the stop.
    expect(stepRowLines(row!, undefined, totals).model).toBeUndefined();
    const [, approval] = stepRows({ view: runView("cancelled", STOPPED_STEPS, []), status: "cancelled", graph: GRAPH, totals: undefined,
      decisions: [ask("ask_1", "policy", 2_100, 3_000, "withdrawn")] });
    expect(approval?.decision?.withdrawn).toBe(true);
    expect(stepRowLines(approval!, calls, totals).model).toBeUndefined();
  });

  it("one approval is one run in Timing (no #2)", () => {
    // The record that asked (+2.0 s to its waiting event at +2.4 s; the server puts the person's 1.4 s on it), the
    // approval (+2.1 s to +3.5 s), and the run it resumed.
    const approval = waited("ask_1", "policy", 2_100, 3_500, { withdrawn: false, decision: "approve" });
    const first = { ...POLICY, humanWaitMs: 1_400 };
    const nodes = [BEFORE, first, approval, traced("policy", 2, 3_500, 1_200, "succeeded"), traced("final", 1, 4_700, 100, "succeeded")];
    const tree = treeOf("succeeded", nodes);
    // The record that asked says what the step did beside its own time; the person's time is the hatched row's alone.
    expect(traceTreeRows(tree, title, local(tree)).rows.filter((row) => row.kind !== "run").map((row) => `${row.kind}: ${row.label}: ${row.meta}`)).toEqual([
      "step: My Agent: Done · 0.8 s", "step: Policy approval: Asked you · 0.4 s", "wait: Approved by you: Policy approval · 1.4 s",
      "step: Policy approval: Done · 1.2 s", "step: Final output: Done · 0.1 s"
    ]);
    expect(timingRow(tree, "step:policy:1").status).toBe("waited");
    const said = details(tree, "step:policy:1");
    expect(said).toMatchObject({ status: "Asked you", took: "0.4 s", person: "1.4 s", waiting: undefined });
    expect(said.text).not.toMatch(/Wait(ed|ing) for you/);
    expect(stepWords(first, tree)).toBe("Asked you");
    // The story shows that one run once.
    const records = [...STOPPED_STEPS, step("policy", "approval", 3, { approved: true }), step("final", "output", 4, "Echo")];
    const story = stepRows({ view: runView("succeeded", records, []), status: "succeeded", graph: GRAPH, totals: undefined,
      decisions: [ask("ask_1", "policy", 2_100, 3_500, "approve")] });
    expect(story.filter((row) => row.kind === "step" && row.nodeId === "policy")).toHaveLength(1);

    // While the run the approval resumed is under way, still one run.
    const resuming = treeOf("running", [BEFORE, POLICY, approval, traced("policy", 2, 3_500, null, "running")], { live: true, endedAt: null });
    expect(traceTreeRows(resuming, title).rows.filter((row) => row.kind === "step" && row.nodeId === "policy").map((row) => `${row.label}: ${row.meta}`))
      .toEqual(["Policy approval: Asked you · 0.4 s", "Policy approval: Running · still open"]);
    // A loop that asks again: its second pass is a second run, #2, as the story and the map count it.
    const loop = treeOf("succeeded", [BEFORE, POLICY, approval, traced("policy", 2, 3_500, 1_200, "succeeded"), traced("policy", 3, 5_000, 300, "waiting"),
      waited("ask_2", "policy", 5_100, 6_000, { withdrawn: false, decision: "approve" }), traced("policy", 4, 6_000, 500, "succeeded")]);
    expect(traceTreeRows(loop, title).rows.filter((row) => row.kind === "step" && row.nodeId === "policy").map((row) => row.label))
      .toEqual(["Policy approval", "Policy approval", "Policy approval #2", "Policy approval #2"]);
  });

  it("a question a save withdrew stays its own row while the attempt the Stop cut is known only from the stream", () => {
    // A save withdrew write_file's question at +3.0 s; Continue ran Assist again, and you stopped it. The page knows of
    // that attempt only from the stream (the view it last read is the running one, with no record of it).
    const save = toolAsk("ask_s", "write_file", 1_200, 3_000);
    const streamed = [{ nodeId: "assist", superstep: 1, status: "cancelled" as const }];
    const stale = runView("running", [step("input", "input", 0, null)], []);
    const rows = stepRows({ view: stale, status: "cancelled", graph: TOOLS, totals: undefined, decisions: [save], executions: streamed });
    expect(shape(rows)).toEqual(["wait:Withdrawn:done", "step:Assist:cancelled"]);
    expect(rows[1]!.decision).toBeUndefined();
    // Once the view says the turn ended at the Stop, the question that Stop withdrew (asked again at +5.5 s) is said on
    // Assist's row; the save's keeps its own.
    const again = toolAsk("ask_c", "write_file", 5_500, 6_000);
    const ended = runView("cancelled", [step("input", "input", 0, null)], [], { endedAt: at(6_000) });
    const read = stepRows({ view: ended, status: "cancelled", graph: TOOLS, totals: undefined, decisions: [save, again], executions: streamed });
    expect(shape(read)).toEqual(["wait:Withdrawn:done", "step:Assist:cancelled"]);
    expect(read[0]!.decision?.interruptId).toBe("ask_s");
    expect(read[1]!.decision).toMatchObject({ interruptId: "ask_c", word: "write_file withdrawn when you stopped", withdrawn: true });

    // Right after the Stop, before the view is read again (the one held was written at +9.0 s, as that attempt ran): the
    // question the Stop withdrew (asked at +9.2 s, withdrawn at +9.6 s) is on Assist's row at once, never a row of its own
    // that then folds away; the save's keeps its own. The rows are the same once the view says the turn ended.
    const late = toolAsk("ask_t", "write_file", 9_200, 9_600);
    const now = stepRows({ view: stale, status: "cancelled", graph: TOOLS, totals: undefined, decisions: [save, late], executions: streamed });
    expect(shape(now)).toEqual(["wait:Withdrawn:done", "step:Assist:cancelled"]);
    expect(now[0]!.decision?.interruptId).toBe("ask_s");
    expect(now[1]).toMatchObject({ waitedMs: 400, decision: { interruptId: "ask_t", word: "write_file withdrawn when you stopped", withdrawn: true, at: at(9_600) } });
    const settled = runView("cancelled", [step("input", "input", 0, null)], [], { endedAt: at(9_600), updatedAt: at(9_600) });
    const reread = stepRows({ view: settled, status: "cancelled", graph: TOOLS, totals: undefined, decisions: [save, late], executions: streamed });
    expect(reread.map((row) => `${row.key}:${row.decision?.interruptId}`)).toEqual(now.map((row) => `${row.key}:${row.decision?.interruptId}`));
  });
});
