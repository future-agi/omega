// The whole native-goto table against LangGraph 1.2.22: for each graph, a plain resume, resume + goto and goto alone, the node runs the
// resumed run makes (a wait that asks counts as a run), and the nodes still waiting at its end. The expected values were recorded from
// LangGraph itself (InMemorySaver, Command(resume=..., goto=...)); the graphs are the ones in this file. Deterministic nodes only.
import { describe, expect, it } from "vitest";
import { decisionStep, defineWorkflow, inputStep, outputStep, subworkflowStep, waitStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";

const edge = (source: string, target: string, loop?: { until: { path: string; equals: string }; maxPasses: number }) => ({ id: `${source}-${target}`, source, target, ...(loop === undefined ? {} : { loop }) });
const ask = () => waitStep("ask", { resumeKey: "ask" });
const GRAPHS: Record<string, { readonly workflow: AgentWorkflow; readonly waits: readonly string[] }> = {
  join: { waits: ["ask"], workflow: defineWorkflow({ id: "join", name: "join",
    steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), ask(), decisionStep("b"), decisionStep("c"), outputStep("post")],
    edges: [edge("input", "pre"), edge("input", "d"), edge("pre", "ask"), edge("ask", "b"), edge("ask", "c"), edge("b", "post"), edge("c", "post"), edge("d", "post")] }).workflow },
  chain: { waits: ["ask"], workflow: defineWorkflow({ id: "chain", name: "chain",
    steps: [inputStep("input"), decisionStep("a"), decisionStep("bb"), decisionStep("c"), ask(), outputStep("e")],
    edges: [edge("input", "a"), edge("a", "bb"), edge("bb", "c"), edge("c", "ask"), edge("ask", "e")] }).workflow },
  sub: { waits: ["ask"], workflow: defineWorkflow({ id: "sub", name: "sub",
    steps: [inputStep("input"), decisionStep("pre"), ask(), outputStep("post"),
      subworkflowStep("sub", defineWorkflow({ id: "sx", name: "sx", steps: [inputStep("input"), outputStep("sx")], edges: [edge("input", "sx")] }))],
    edges: [edge("input", "pre"), edge("input", "sub"), edge("pre", "ask"), edge("ask", "post"), edge("sub", "post")] }).workflow },
  seq: { waits: ["w", "ask"], workflow: defineWorkflow({ id: "seq", name: "seq",
    steps: [inputStep("input"), waitStep("w", { resumeKey: "w" }), ask(), outputStep("post")],
    edges: [edge("input", "w"), edge("w", "ask"), edge("ask", "post")] }).workflow },
  tail: { waits: ["ask", "fin"], workflow: defineWorkflow({ id: "tail", name: "tail",
    steps: [inputStep("input"), decisionStep("pre"), ask(), decisionStep("post"), waitStep("fin", { resumeKey: "fin" }), outputStep("done")],
    edges: [edge("input", "pre"), edge("pre", "ask"), edge("ask", "post"), edge("post", "fin"), edge("fin", "done")] }).workflow },
  // input > body > ask (a wait, asked once per pass: ask#pass1, ask#pass2, ...) > gate > out, and a loop edge gate > body that is always taken until its 3 passes are spent.
  loop: { waits: ["ask"], workflow: defineWorkflow({ id: "loop", name: "loop",
    steps: [inputStep("input"), decisionStep("body"), ask(), decisionStep("gate"), outputStep("out")],
    edges: [edge("input", "body"), edge("body", "ask"), edge("ask", "gate"), edge("gate", "out"), edge("gate", "body", { until: { path: "output", equals: "stop" }, maxPasses: 3 })] }).workflow }
};

// [graph, mode, goto, node runs after the resume, nodes waiting at the end]
const TABLE: ReadonlyArray<readonly [string, "resume" | "resume+goto" | "goto", string | null, Record<string, number>, string[]]> = [
  ["join", "resume", null, {ask: 1, b: 1, c: 1, post: 1}, []],
  ["join", "resume+goto", "pre", {ask: 2, b: 1, c: 1, pre: 1}, ["ask"]],
  ["join", "goto", "pre", {ask: 1, pre: 1}, ["ask"]],
  ["join", "resume+goto", "d", {ask: 1, b: 1, c: 1, d: 1, post: 1}, []],
  ["join", "goto", "d", {ask: 1, d: 1}, ["ask"]],
  ["join", "resume+goto", "b", {ask: 1, b: 2, c: 1, post: 1}, []],
  ["join", "goto", "b", {ask: 1, b: 1}, ["ask"]],
  ["join", "resume+goto", "post", {ask: 1, b: 1, c: 1, post: 2}, []],
  ["join", "goto", "post", {ask: 1, post: 1}, ["ask"]],
  ["chain", "resume", null, {ask: 1, e: 1}, []],
  ["chain", "resume+goto", "a", {a: 1, ask: 2, bb: 1, c: 1, e: 1}, ["ask"]],
  ["chain", "goto", "a", {a: 1, ask: 1}, ["ask"]],
  ["chain", "resume+goto", "bb", {ask: 2, bb: 1, c: 1, e: 1}, ["ask"]],
  ["chain", "goto", "bb", {ask: 1, bb: 1}, ["ask"]],
  ["chain", "resume+goto", "c", {ask: 2, c: 1, e: 1}, ["ask"]],
  ["chain", "goto", "c", {ask: 1, c: 1}, ["ask"]],
  ["sub", "resume", null, {ask: 1, post: 1}, []],
  ["sub", "resume+goto", "pre", {ask: 2, post: 1, pre: 1}, ["ask"]],
  ["sub", "goto", "pre", {ask: 1, pre: 1}, ["ask"]],
  ["sub", "resume+goto", "sub", {ask: 1, post: 1, sub: 1}, []],
  ["sub", "goto", "sub", {ask: 1, sub: 1}, ["ask"]],
  ["seq", "resume", null, {ask: 1, post: 1}, []],
  ["seq", "resume+goto", "w", {ask: 1, w: 1}, ["w"]],
  ["seq", "goto", "w", {ask: 1, w: 1}, ["ask", "w"]],
  ["tail", "resume", null, {ask: 1, fin: 1, post: 1}, ["fin"]],
  ["tail", "resume+goto", "pre", {ask: 2, post: 1, pre: 1}, ["ask"]],
  ["tail", "goto", "pre", {ask: 1, pre: 1}, ["ask"]],
  ["tail", "resume+goto", "post", {ask: 1, fin: 1, post: 2}, ["fin"]],
  ["tail", "goto", "post", {ask: 1, post: 1}, ["ask"]],
  ["tail", "resume+goto", "fin", {ask: 1, fin: 1}, ["fin"]],
  ["tail", "goto", "fin", {ask: 1, fin: 1}, ["ask", "fin"]],
  // The loop: a goto-resumed wait inside a pass asks again at the same pass key; a taken loop edge in a goto-resumed run triggers its target.
  ["loop", "resume", null, {ask: 2, body: 1, gate: 1}, ["ask"]],
  ["loop", "resume+goto", "body", {ask: 2, body: 1, gate: 1}, ["ask"]],
  ["loop", "resume+goto", "gate", {ask: 2, body: 2, gate: 2}, ["ask"]],
  ["loop", "goto", "body", {ask: 1, body: 1}, ["ask"]],
  ["loop", "goto", "gate", {ask: 1, gate: 1}, ["ask"]],
];

// [graph, mode, goto, resume calls until nothing waits, node runs over all of them]: the first call as the mode says, then a plain resume each.
const DRAIN: ReadonlyArray<readonly [string, "resume" | "resume+goto", string | null, number, Record<string, number>]> = [
  ["loop", "resume", null, 3, {ask: 5, body: 2, gate: 3}],
  ["loop", "resume+goto", "body", 4, {ask: 7, body: 3, gate: 4}],
  ["loop", "resume+goto", "gate", 3, {ask: 5, body: 2, gate: 4}],
];

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });
const KNOWN_ANSWERS: Record<string, Record<string, string>> = { seq: { w: "w1" }, tail: {}, join: {}, chain: {}, sub: {}, loop: {} };
/** The resume key an answer to the graph's ask goes under: a wait in a loop reads one key per pass. */
const askKey = (graph: string, pass = 1) => (graph === "loop" ? `ask#pass${pass}` : "ask");

/** Runs the graph to the wait the lens graphs share: join/chain/sub/tail wait at ask on the first run; seq waits at w, is answered, and then waits at ask. */
async function waitingAtAsk(name: string): Promise<{ readonly checkpoint: AgentWorkflowCheckpoint; readonly previous: readonly AgentWorkflowCheckpoint[]; readonly input: object }> {
  const workflow = GRAPHS[name]!.workflow;
  const known = KNOWN_ANSWERS[name]!;
  let run = await runner().run(workflow, { input: { question: "go?" } });
  if (name === "seq") run = await runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: known } }, { checkpoint: copy(run.checkpoints.at(-1)!), previousCheckpoints: run.checkpoints, previousSteps: run.steps });
  expect(run.status).toBe("waiting");
  const before = [...run.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.join() === "ask") ?? run.checkpoints.at(-1)!;
  return { checkpoint: copy(before), previous: run.checkpoints, input: { known } };
}

/** What a thread command makes of a goto (studio's plannedWithGoto): the checkpoint with the goto's node next beside the waiting one and recorded in state.gotoRuns. */
function withGoto(before: AgentWorkflowCheckpoint, target: string): AgentWorkflowCheckpoint {
  return { ...before, id: `goto-${target}`, nextNodeIds: [...new Set([...before.nextNodeIds, target])], state: { ...before.state, ...(before.nextNodeIds.includes(target) ? {} : { gotoRuns: [target] }) } };
}

function waitingNodes(run: AgentWorkflowRunOutput): string[] {
  if (run.status !== "waiting") return [];
  const top = Math.max(...run.steps.filter((step) => step.status === "waiting").map((step) => step.superstep));
  return [...new Set(run.steps.filter((step) => step.status === "waiting" && step.superstep === top).map((step) => step.nodeId))].sort();
}

/** The node runs after superstep `after`; the twin loop graph's end node `out` has no node in the LangGraph graph (its END), so it is not counted. */
function runs(run: AgentWorkflowRunOutput, after: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const step of run.steps) if (step.superstep > after && step.nodeId !== "input" && (step.status === "succeeded" || step.status === "waiting") && step.nodeId !== "sx" && step.nodeId !== "out") counts[step.nodeId] = (counts[step.nodeId] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort());
}

describe("a native goto against LangGraph, the whole table", () => {
  it.each(TABLE.map((row) => [`${row[0]}: ${row[1]}${row[2] === null ? "" : ` ${row[2]}`}`, ...row] as const))("%s", async (_label, graph, mode, target, counts, pending) => {
    const { checkpoint, previous, input } = await waitingAtAsk(graph);
    const known = (input as { known: Record<string, string> }).known;
    const planned = target === null ? checkpoint : withGoto(checkpoint, target);
    const answers = mode === "goto" ? known : { ...known, [askKey(graph)]: "ans" };
    const resumed = await runner().resume(GRAPHS[graph]!.workflow, { input: { question: "go?" }, metadata: { workflowResumes: answers } },
      { checkpoint: planned, previousCheckpoints: [...previous.slice(0, -1), planned] });
    expect({ runs: runs(resumed, checkpoint.superstep), waiting: waitingNodes(resumed) }).toEqual({ runs: counts, waiting: pending });
    if (graph === "loop" && mode === "resume+goto" && target === "body") {
      // The wait asks again at the pass it was asked at; the pass after it is not reached.
      const keys = resumed.steps.filter((step) => step.status === "waiting").map((step) => step.waiting?.resumeKey);
      expect(keys).toContain("ask#pass1");
      expect(keys).not.toContain("ask#pass2");
    }
  });

  it.each(DRAIN.map((row) => [`${row[0]}: drain ${row[1]}${row[2] === null ? "" : ` ${row[2]}`}`, ...row] as const))("%s", async (_label, graph, mode, target, calls, totals) => {
    const { checkpoint, previous } = await waitingAtAsk(graph);
    const workflow = GRAPHS[graph]!.workflow;
    let resumed = await runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: { [askKey(graph)]: "ans" } } },
      { checkpoint: mode === "resume" || target === null ? checkpoint : withGoto(checkpoint, target), previousCheckpoints: [...previous.slice(0, -1), checkpoint] });
    let made = 1;
    while (resumed.status === "waiting" && made < 20) {
      const key = resumed.steps.filter((step) => step.status === "waiting").at(-1)!.waiting!.resumeKey!;
      resumed = await runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: { [key]: "ans" } } },
        { checkpoint: copy(resumed.checkpoints.at(-1)!), previousCheckpoints: resumed.checkpoints, previousSteps: resumed.steps });
      made += 1;
    }
    expect({ calls: made, status: resumed.status, runs: runs(resumed, checkpoint.superstep) }).toEqual({ calls, status: "succeeded", runs: totals });
  });
});
