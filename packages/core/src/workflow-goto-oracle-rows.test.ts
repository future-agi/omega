// Native goto against LangGraph 1.2.22 on command sequences: every row names a graph, the commands sent to the thread one after the other
// (resume, goto:<node>[+<node>], resume+goto:<node>[+<node>]), the node runs all of them make after the first wait (a wait that asks counts as
// a run) and the nodes waiting at the end. The expected runs are what LangGraph did, produced by sdks/python/omega_bridge/fixtures/
// langgraph-python/goto_oracle.py (scripts/python-fixtures/goto-oracle.test.mjs checks every row of ROWS against it). Deterministic.
import { describe, expect, it } from "vitest";
import { decisionStep, defineWorkflow, inputStep, outputStep, waitStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";

const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target });
const ask = () => waitStep("ask", { resumeKey: "ask" });
export const GRAPHS: Record<string, AgentWorkflow> = {
  join: defineWorkflow({ id: "join", name: "join",
    steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), ask(), decisionStep("b"), decisionStep("c"), outputStep("post")],
    edges: [edge("input", "pre"), edge("input", "d"), edge("pre", "ask"), edge("ask", "b"), edge("ask", "c"), edge("b", "post"), edge("c", "post"), edge("d", "post")] }).workflow,
  // a join whose sources arrive in different steps: a runs beside b, b2 follows b, and post needs a and b2.
  stag: defineWorkflow({ id: "stag", name: "stag",
    steps: [inputStep("input"), decisionStep("a"), decisionStep("b"), decisionStep("b2"), decisionStep("post"), ask(), outputStep("e")],
    edges: [edge("input", "a"), edge("input", "b"), edge("b", "b2"), edge("a", "post"), edge("b2", "post"), edge("post", "ask"), edge("ask", "e")] }).workflow,
  // f feeds the wait and b in one step, so b has run when the step stops at the wait.
  fan: defineWorkflow({ id: "fan", name: "fan",
    steps: [inputStep("input"), decisionStep("f"), ask(), decisionStep("b"), decisionStep("c"), outputStep("d")],
    edges: [edge("input", "f"), edge("f", "ask"), edge("f", "b"), edge("b", "c"), edge("ask", "d")] }).workflow,
  // a wait feeding b, then post; and a wait feeding the chain b > c > e.
  ws: defineWorkflow({ id: "ws", name: "ws",
    steps: [inputStep("input"), decisionStep("a"), ask(), decisionStep("b"), outputStep("post")],
    edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "b"), edge("b", "post")] }).workflow,
  down: defineWorkflow({ id: "down", name: "down",
    steps: [inputStep("input"), decisionStep("a"), ask(), decisionStep("b"), decisionStep("c"), outputStep("e")],
    edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "b"), edge("b", "c"), edge("c", "e")] }).workflow,
  // a wait feeding b, which feeds a second wait w2 and then e; and rw, where b feeds c and w2, which join at e.
  rw2: defineWorkflow({ id: "rw2", name: "rw2",
    steps: [inputStep("input"), decisionStep("a"), ask(), decisionStep("b"), waitStep("w2", { resumeKey: "w2" }), outputStep("e")],
    edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "b"), edge("b", "w2"), edge("w2", "e")] }).workflow,
  rw: defineWorkflow({ id: "rw", name: "rw",
    steps: [inputStep("input"), decisionStep("a"), ask(), decisionStep("b"), decisionStep("c"), waitStep("w2", { resumeKey: "w2" }), outputStep("e")],
    edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "b"), edge("b", "c"), edge("b", "w2"), edge("c", "e"), edge("w2", "e")] }).workflow,
  // a wait feeding j and k, which join at e.
  rj: defineWorkflow({ id: "rj", name: "rj",
    steps: [inputStep("input"), decisionStep("a"), ask(), decisionStep("j"), decisionStep("k"), outputStep("e")],
    edges: [edge("input", "a"), edge("a", "ask"), edge("ask", "j"), edge("ask", "k"), edge("j", "e"), edge("k", "e")] }).workflow,
  // feed starts two waits at once; post joins them.
  twowaits: defineWorkflow({ id: "twowaits", name: "twowaits",
    steps: [inputStep("input"), decisionStep("feed"), waitStep("w1", { resumeKey: "w1" }), waitStep("w2", { resumeKey: "w2" }), outputStep("post")],
    edges: [edge("input", "feed"), edge("feed", "w1"), edge("feed", "w2"), edge("w1", "post"), edge("w2", "post")] }).workflow,
  // a fan-out source f, and z, a join of b and the wait.
  fanjoin: defineWorkflow({ id: "fanjoin", name: "fanjoin",
    steps: [inputStep("input"), decisionStep("f"), decisionStep("a"), decisionStep("b"), ask(), decisionStep("z"), outputStep("fin")],
    edges: [edge("input", "f"), edge("f", "a"), edge("f", "b"), edge("a", "ask"), edge("b", "z"), edge("ask", "z"), edge("z", "fin")] }).workflow,
  // x is fed by two separate edges, a > x and the wait > x: a join natively (x waits for both), an OR trigger in LangGraph (x runs when either has).
  j2x: defineWorkflow({ id: "j2x", name: "j2x",
    steps: [inputStep("input"), decisionStep("a"), decisionStep("g"), ask(), outputStep("x")],
    edges: [edge("input", "a"), edge("input", "g"), edge("g", "ask"), edge("a", "x"), edge("ask", "x")] }).workflow,
  // input > body > ask (a wait, asked once per pass) > gate > out, a loop edge gate > body taken until three passes are spent, and a second
  // branch body > b2 > gate: gate joins ask and b2, and a goto of body, gate or b2 adds a second path into it.
  d1: defineWorkflow({ id: "d1", name: "d1",
    steps: [inputStep("input"), decisionStep("body"), ask(), decisionStep("b2"), decisionStep("gate"), outputStep("out")],
    edges: [edge("input", "body"), edge("body", "ask"), edge("body", "b2"), edge("ask", "gate"), edge("b2", "gate"), edge("gate", "out"),
      { id: "gate-body", source: "gate", target: "body", loop: { until: { path: "output", equals: "stop" }, maxPasses: 3 } }] }).workflow
};

// [graph, commands, node runs after the first wait, nodes waiting at the end]
export const ROWS: ReadonlyArray<readonly [string, readonly string[], Record<string, number>, string[]]> = [
  ["stag", ["resume"], {ask: 1, e: 1}, []],
  ["stag", ["resume+goto:a+b"], {a: 1, ask: 2, b: 1, b2: 1, e: 1, post: 1}, ["ask"]],
  ["stag", ["goto:a", "goto:b", "resume"], {a: 1, ask: 4, b: 1, b2: 1, e: 1, post: 1}, ["ask"]],
  ["join", ["resume+goto:pre", "resume"], {ask: 3, b: 2, c: 2, post: 1, pre: 1}, []],
  ["fan", ["resume"], {ask: 1, c: 1, d: 1}, []],
  ["fan", ["goto:b"], {ask: 1}, ["ask"]],
  ["fan", ["resume+goto:b"], {ask: 1, c: 1, d: 1}, []],
  ["fanjoin", ["resume"], {ask: 1, fin: 1, z: 1}, []],
  ["fanjoin", ["resume+goto:z"], {ask: 1, fin: 2, z: 2}, []],
  ["fanjoin", ["goto:f"], {ask: 1, f: 1}, ["ask"]],
  ["fanjoin", ["resume+goto:f"], {a: 1, ask: 2, b: 1, f: 1, fin: 1, z: 1}, ["ask"]],
  // Two waits fed by one node, one answered, then the feeder as a goto target: the answered wait asks again in the later drain. LangGraph runs
  // the body of a wait that stays pending again on every call, so the counts of w2 (and of the waits' extra asks) are not part of the row.
  ["twowaits", ["resume@w1", "drain"], {post: 1, w1: 1}, []],
  ["twowaits", ["resume@w1", "goto:feed", "drain"], {feed: 1, post: 2, w1: 3}, []],
  ["twowaits", ["resume@w1", "resume@w2+goto:feed", "drain"], {feed: 1, post: 2, w1: 3}, []],
  // d1: the loop with a second branch into gate, every command followed by answering the waits until none is left. LangGraph's pass count is taken
  // per node and pass (a pass starts when body runs), as native counts it.
  ["d1", ["resume", "drain"], {ask: 5, b2: 2, body: 2, gate: 3, out: 1}, []],
  ["d1", ["resume+goto:body", "drain"], {ask: 7, b2: 3, body: 3, gate: 4, out: 2}, []],
  ["d1", ["goto:gate", "drain"], {ask: 6, b2: 2, body: 2, gate: 4, out: 2}, []],
  ["d1", ["resume+goto:gate", "drain"], {ask: 5, b2: 2, body: 2, gate: 4, out: 2}, []],
  ["d1", ["goto:b2", "drain"], {ask: 6, b2: 2, body: 2, gate: 3, out: 1}, []],
  ["d1", ["resume+goto:b2", "drain"], {ask: 5, b2: 2, body: 2, gate: 3, out: 1}, []],
  ["d1", ["goto:b2", "resume", "drain"], {ask: 6, b2: 2, body: 2, gate: 3, out: 1}, []],
  ["d1", ["resume+goto:body+b2", "drain"], {ask: 7, b2: 3, body: 3, gate: 4, out: 2}, []],
  // A goto-only command runs its target beside the wait; the nodes that target feeds run in the step that answers the wait, as extra tasks (LangGraph keeps
  // the target's writes pending), and again when the wait's own edges reach the target.
  ["ws", ["goto:b", "resume"], {ask: 2, b: 2, post: 2}, []],
  ["ws", ["goto:b", "drain"], {ask: 2, b: 2, post: 2}, []],
  ["down", ["goto:c", "resume"], {ask: 2, b: 1, c: 2, e: 2}, []],
  ["down", ["goto:b", "resume", "drain"], {ask: 2, b: 2, c: 2, e: 2}, []],
  // A goto of a node that ran where the wait stopped runs nothing, on the second and third goto-only command too.
  ["fan", ["goto:b", "goto:b"], {ask: 2}, ["ask"]],
  ["fan", ["goto:b", "goto:b", "resume"], {ask: 3, c: 1, d: 1}, []],
  ["fan", ["goto:b", "goto:b", "goto:b"], {ask: 3}, ["ask"]],
  ["d1", ["goto:gate", "goto:gate", "goto:gate", "drain"], {ask: 8, b2: 2, body: 2, gate: 4, out: 2}, []],
  ["d1", ["goto:b2", "goto:b2", "drain"], {ask: 7, b2: 2, body: 2, gate: 3, out: 1}, []],
  // A goto-only command runs no node an earlier goto left ready; the nodes a goto of a node already run feeds run once.
  ["down", ["goto:b", "goto:b"], {ask: 2, b: 1}, ["ask"]],
  ["down", ["goto:b", "goto:b", "resume"], {ask: 3, b: 2, c: 2, e: 2}, []],
  ["down", ["goto:b", "goto:b", "drain"], {ask: 3, b: 2, c: 2, e: 2}, []],
  ["down", ["goto:b", "goto:c", "resume", "drain"], {ask: 3, b: 2, c: 3, e: 3}, []],
  ["down", ["goto:c", "goto:b", "resume", "drain"], {ask: 3, b: 2, c: 3, e: 3}, []],
  ["rw2", ["goto:b", "drain"], {ask: 2, b: 2, e: 2, w2: 4}, []],
  ["rw2", ["goto:b", "goto:b", "drain"], {ask: 3, b: 2, e: 2, w2: 4}, []],
  ["rw", ["goto:b", "resume"], {ask: 2, b: 2, c: 1, w2: 1}, ["w2"]],
  ["rw", ["goto:b", "goto:b", "drain"], {ask: 3, b: 2, c: 2, e: 2, w2: 4}, []],
  ["rw", ["goto:b", "drain"], {ask: 2, b: 2, c: 2, e: 2, w2: 4}, []],
  // The four sequences studio's HTTP test sends (a second goto, with and without an answer, before and after an answered goto).
  ["join", ["goto:pre", "goto:pre"], {ask: 2, pre: 1}, ["ask"]],
  ["join", ["goto:pre", "resume+goto:pre"], {ask: 3, b: 1, c: 1, pre: 1}, ["ask"]],
  ["join", ["goto:pre", "goto:d"], {ask: 2, d: 1, pre: 1}, ["ask"]],
  ["join", ["resume+goto:pre", "goto:pre"], {ask: 3, b: 1, c: 1, pre: 2}, ["ask"]],
  ["d1", ["goto:body", "goto:b2", "resume", "drain"], {ask: 9, b2: 3, body: 3, gate: 4, out: 2}, []],
  // Goto-only commands one after the other, before the wait is answered: each command's nodes are kept, and the wait asks once for each.
  ["join", ["goto:pre", "goto:pre", "drain"], {ask: 5, b: 2, c: 2, post: 1, pre: 1}, []],
  ["stag", ["goto:post", "goto:b", "drain"], {ask: 5, b: 1, b2: 1, e: 2, post: 1}, []],
  ["d1", ["goto:gate", "goto:gate", "goto:gate"], {ask: 3, gate: 1}, ["ask"]],
  // A second goto alone, then one answer: the wait that is still pending asks once more, and a plain answer after the second pending ask finishes the thread.
  ["join", ["goto:pre", "goto:pre", "resume"], {ask: 4, b: 1, c: 1, pre: 1}, ["ask"]],
  ["join", ["goto:pre", "goto:pre", "resume", "drain"], {ask: 5, b: 2, c: 2, post: 1, pre: 1}, []],
  // A join fed by two nodes of one wait, with one of them as the goto target.
  ["rj", ["goto:k", "drain"], {ask: 2, e: 1, j: 1, k: 2}, []],
  ["rj", ["goto:j", "drain"], {ask: 2, e: 1, j: 2, k: 1}, []],
  // A fork at the checkpoint before a goto that ran a node beside a wait the fork answers: the fork's counts equal LangGraph's.
  ["rw", ["goto:b", "fork:resume"], {ask: 2, b: 2, c: 1, w2: 1}, ["w2"]],
  ["rw2", ["goto:b", "fork:resume"], {ask: 2, b: 2, w2: 1}, ["w2"]]
];
// Where native and LangGraph still differ, each row beside the other's answer: [graph, commands, which runs are counted (after the first wait, or the whole thread),
// native runs, native waiting, LangGraph runs, LangGraph waiting, why]. scripts/python-fixtures/goto-oracle.test.mjs checks the LangGraph half against the oracle.
export const DIFFERENCES: ReadonlyArray<readonly [string, readonly string[], "after" | "whole", Record<string, number>, string[], Record<string, number>, string[], string]> = [
  // A node fed by two separate edges runs once natively, when both have run; LangGraph runs it when either has, so x runs once before the wait and once after.
  ["j2x", ["resume"], "whole", {a: 1, ask: 2, g: 1, input: 1, x: 1}, [], {a: 1, ask: 2, g: 1, input: 1, x: 2}, [], "a node with two incoming edges is a join natively and an OR trigger in LangGraph"],
  // The same two kinds of difference on other graphs. A node with two incoming edges is an OR trigger in LangGraph (x runs when either edge has fired) and a join natively.
  ["j2x", ["goto:x", "drain"], "after", {ask: 2, x: 2}, [], {ask: 2, x: 1}, [], "a node with two incoming edges is a join natively and an OR trigger in LangGraph"],
  ["j2x", ["goto:g", "drain"], "after", {ask: 4, g: 1, x: 1}, [], {ask: 4, g: 1, x: 2}, [], "a node with two incoming edges is a join natively and an OR trigger in LangGraph"],
  ["j2x", ["resume+goto:g", "resume+goto:x", "drain"], "after", {ask: 3, g: 1, x: 1}, [], {ask: 3, g: 1, x: 2}, [], "a node with two incoming edges is a join natively and an OR trigger in LangGraph"],
  // A goto-only command on a join or a fan-out source, then the answer: LangGraph runs the nodes downstream once more than native does.
  ["fanjoin", ["goto:z", "drain"], "after", {ask: 2, fin: 1, z: 2}, [], {ask: 2, fin: 2, z: 2}, [], "the node a goto of a join feeds runs once natively, and once for each run of the join in LangGraph"],
  ["fan", ["goto:f", "drain"], "after", {ask: 4, b: 1, c: 1, d: 2, f: 1}, [], {ask: 4, b: 1, c: 2, d: 2, f: 1}, [], "the node a goto of a fan-out source feeds through a node that ran beside the wait runs once natively, twice in LangGraph"],
  ["fanjoin", ["goto:z", "goto:z", "drain"], "after", {ask: 3, fin: 1, z: 2}, [], {ask: 3, fin: 2, z: 2}, [], "a second goto of a join, as the first: the node the join feeds runs once natively, and once for each run of the join in LangGraph"],
  ["fan", ["goto:f", "goto:f", "drain"], "after", {ask: 5, b: 1, c: 1, d: 2, f: 1}, [], {ask: 5, b: 1, c: 2, d: 2, f: 1}, [], "a second goto of a fan-out source, as the first: the node fed through a node that ran beside the wait runs once natively, twice in LangGraph"],
  ["d1", ["goto:body", "goto:gate", "drain"], "after", {ask: 7, b2: 2, body: 3, gate: 4, out: 2}, [], {ask: 9, b2: 3, body: 3, gate: 5, out: 3}, [], "a goto of body and then of gate starts two tracks in LangGraph; native counts one pass for each run of body and runs a node once for each pass"],
  // A fork at the checkpoint before a goto: LangGraph made no checkpoint for the goto, so the fork keeps the goto's work (post runs twice, once for the goto's b and once for the b the answer triggers);
  // a native fork starts from the state before the goto.
  ["ws", ["goto:b", "fork:resume"], "after", {ask: 2, b: 2, post: 1}, [], {ask: 2, b: 2, post: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["d1", ["resume", "resume+goto:body", "drain"], "after", {ask: 7, b2: 3, body: 3, gate: 4, out: 2}, [], {ask: 5, b2: 2, body: 2, gate: 3, out: 2}, [], "a goto of body after one answered pass starts a second track in LangGraph, which native counts as a pass"],
  ["d1", ["goto:gate", "goto:gate", "drain"], "after", {ask: 8, b2: 2, body: 2, gate: 4, out: 2}, [], {ask: 7, b2: 2, body: 2, gate: 4, out: 2}, [], "a second goto-only command on a loop's join asks the wait one time more natively"],
  // Two goto-only commands that each run one source of a join: the join runs once natively, when the answer reaches it, and again in LangGraph.
  ["rj", ["goto:k", "goto:j", "drain"], "after", {ask: 3, e: 1, j: 2, k: 2}, [], {ask: 3, e: 2, j: 2, k: 2}, [], "a join made ready by two goto-only commands, one for each of its sources, runs once natively and twice in LangGraph"],
  ["rj", ["goto:k", "goto:j", "resume"], "after", {ask: 3, e: 1, j: 2, k: 2}, [], {ask: 3, e: 2, j: 2, k: 2}, [], "a join made ready by two goto-only commands, one for each of its sources, runs once natively and twice in LangGraph"],
  // A fork at the checkpoint before a goto-only command, resumed. A native fork starts from the state before the goto; LangGraph keeps the goto's work in that checkpoint.
  ["d1", ["goto:gate", "fork:resume"], "after", {ask: 2, gate: 1}, ["ask"], {ask: 3, b2: 1, body: 2, gate: 2}, ["ask"], "a fork at the checkpoint before a goto of a loop's join starts from the state before it natively; LangGraph keeps the goto's work, which includes a run of the loop's first node"],
  ["d1", ["goto:gate", "fork:resume", "drain"], "after", {ask: 7, b2: 2, body: 2, gate: 4, out: 1}, [], {ask: 6, b2: 2, body: 2, gate: 4, out: 2}, [], "a fork at the checkpoint before a goto of a loop's join, answered one wait at a time, asks the wait once more and runs out once less natively"],
  ["down", ["goto:b", "fork:resume"], "after", {ask: 2, b: 2, c: 1, e: 1}, [], {ask: 2, b: 2, c: 2, e: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["down", ["goto:b", "fork:resume", "drain"], "after", {ask: 2, b: 2, c: 1, e: 1}, [], {ask: 2, b: 2, c: 2, e: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["down", ["goto:c", "fork:resume"], "after", {ask: 2, b: 1, c: 2, e: 1}, [], {ask: 2, b: 1, c: 2, e: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["down", ["goto:c", "fork:resume", "drain"], "after", {ask: 2, b: 1, c: 2, e: 1}, [], {ask: 2, b: 1, c: 2, e: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["rw", ["goto:b", "fork:resume", "drain"], "after", {ask: 2, b: 2, c: 1, e: 1, w2: 2}, [], {ask: 2, b: 2, c: 2, e: 2, w2: 4}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["rw2", ["goto:b", "fork:resume", "drain"], "after", {ask: 2, b: 2, e: 1, w2: 2}, [], {ask: 2, b: 2, e: 2, w2: 4}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["fanjoin", ["goto:z", "fork:resume"], "after", {ask: 2, fin: 1, z: 2}, [], {ask: 2, fin: 2, z: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["fanjoin", ["goto:z", "fork:resume", "drain"], "after", {ask: 2, fin: 1, z: 2}, [], {ask: 2, fin: 2, z: 2}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["fan", ["goto:f", "fork:resume"], "after", {ask: 2, c: 1, d: 1, f: 1}, [], {ask: 3, b: 1, c: 1, d: 1, f: 1}, ["ask"], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
  ["fan", ["goto:f", "fork:resume", "drain"], "after", {ask: 2, c: 1, d: 1, f: 1}, [], {ask: 4, b: 1, c: 2, d: 2, f: 1}, [], "a fork at the checkpoint before a goto starts from the state before it natively; LangGraph keeps the goto's work in that checkpoint"],
];
/** Nodes whose run counts a row leaves out, with the reason above. */
const NOT_COUNTED: Record<string, readonly string[]> = { twowaits: ["w2"] };

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });

/** What a thread command makes of a goto (studio's plannedWithGoto): the checkpoint with the goto's nodes next beside the waiting one, recorded in state.gotoRuns. */
function withGoto(base: AgentWorkflowCheckpoint, targets: readonly string[]): AgentWorkflowCheckpoint {
  const added = targets.filter((node) => !base.nextNodeIds.includes(node));
  return { ...base, id: `goto-${targets.join("-")}`, nextNodeIds: [...new Set([...base.nextNodeIds, ...targets])], state: { ...base.state, ...(added.length === 0 ? {} : { gotoRuns: added }) } };
}

function waitingNodes(run: AgentWorkflowRunOutput): string[] {
  if (run.status !== "waiting") return [];
  const top = Math.max(...run.steps.filter((step) => step.status === "waiting").map((step) => step.superstep));
  return [...new Set(run.steps.filter((step) => step.status === "waiting" && step.superstep === top).map((step) => step.nodeId))].sort();
}

/** The runs the commands made: every step after the first run's (a wait that asks counts, as an interrupted node does in LangGraph). */
function runs(run: AgentWorkflowRunOutput, firstSteps: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const step of run.steps.slice(firstSteps)) if (step.status === "succeeded" || step.status === "waiting") counts[step.nodeId] = (counts[step.nodeId] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort());
}

/** Sends the commands one after the other, each from the last checkpoint the thread holds, and totals the runs. */
export async function sendCommands(graph: string, commands: readonly string[], whole = false): Promise<{ runs: Record<string, number>; waiting: string[] }> {
  const workflow = GRAPHS[graph]!;
  const first = await runner().run(workflow, { input: { question: "go?" } });
  expect(first.status).toBe("waiting");
  const before = [...first.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.join() === "ask") ?? first.checkpoints.at(-1)!;
  let base = copy(before);
  const origin = copy(before);
  let previous = first.checkpoints.slice(0, -1);
  let steps: AgentWorkflowRunOutput["steps"] = first.steps;
  let run = first;
  const send = async (planned: AgentWorkflowCheckpoint, answers: Record<string, string>): Promise<void> => {
    run = await runner().resume(workflow, { input: { question: "go?" }, ...(Object.keys(answers).length === 0 ? {} : { metadata: { workflowResumes: answers } }) },
      { checkpoint: planned, previousCheckpoints: [...previous, planned], previousSteps: steps });
    base = copy(run.checkpoints.at(-1)!);
    previous = run.checkpoints.slice(0, -1);
    steps = run.steps;
  };
  for (const command of commands) {
    if (command === "drain") {
      // Answer one wait at a time until nothing waits.
      for (let made = 0; run.status === "waiting" && made < 20; made += 1) {
        // The first wait in node order among the ones the last waiting step left pending, as LangGraph lists its interrupts.
        const top = Math.max(...run.steps.filter((step) => step.status === "waiting").map((step) => step.superstep));
        const pending = run.steps.filter((step) => step.status === "waiting" && step.superstep === top);
        const order = workflow.nodes.map((node) => node.id);
        pending.sort((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId));
        await send(base, { [pending[0]!.waiting!.resumeKey!]: "ans" });
      }
      continue;
    }
    if (command === "fork:resume") {
      // A fork at the checkpoint before the commands: the state it holds is the one before the goto, so the goto's work is not in it.
      await send(copy(origin), { ask: "ans" });
      continue;
    }
    const [kind, gotoList] = command.split(":");
    const head = kind!.split("+");
    const resumeKey = head.find((part) => part === "resume" || part.startsWith("resume@"));
    // A bare resume answers the wait the last call left (its key is "ask#pass<n>" in a loop); a named one answers that wait.
    const waitingKeys = run.steps.filter((step) => step.status === "waiting" && step.superstep === Math.max(...run.steps.filter((s) => s.status === "waiting").map((s) => s.superstep))).map((step) => step.waiting!.resumeKey!);
    await send(gotoList === undefined ? base : withGoto(base, gotoList.split("+")), resumeKey === undefined ? {} : { [resumeKey.split("@")[1] ?? waitingKeys[0] ?? "ask"]: "ans" });
  }
  return { runs: Object.fromEntries(Object.entries(runs(run, whole ? 0 : first.steps.length)).filter(([node]) => !(NOT_COUNTED[graph] ?? []).includes(node))), waiting: waitingNodes(run) };
}

describe("a native goto against LangGraph, command sequences", () => {
  it.each(ROWS.map((row) => [`${row[0]}: ${row[1].join(" > ")}`, ...row] as const))("%s", async (_label, graph, commands, expectedRuns, waiting) => {
    expect(await sendCommands(graph, commands)).toEqual({ runs: expectedRuns, waiting });
  });
});

describe("where a native goto and LangGraph differ", () => {
  it.each(DIFFERENCES.map((row) => [`${row[0]}: ${row[1].join(" > ")}`, ...row] as const))("%s", async (_label, graph, commands, counted, native, nativeWaiting) => {
    expect(await sendCommands(graph, commands, counted === "whole")).toEqual({ runs: native, waiting: nativeWaiting });
  });
});
