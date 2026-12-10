// A checkpoint with no state.gotoRuns resumes exactly as it did before a goto's options existed, also when its next nodes hold an extra node
// beside the wait (a fork or an edit can leave one). The expected records were produced by a build of 6df20fdb, before the goto re-run
// options, running these same cases; they hold each run's steps (superstep, node, status, wait key) and its last checkpoint. Set
// OMEGA_GOTO_PLAIN_RECORD=<file> to write the records of the build under test instead of comparing them.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decisionStep, defineWorkflow, inputStep, outputStep, waitStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";

const edge = (source: string, target: string, loop?: { until: { path: string; equals: string }; maxPasses: number }) => ({ id: `${source}-${target}`, source, target, ...(loop === undefined ? {} : { loop }) });
const ask = () => waitStep("ask", { resumeKey: "ask" });
const GRAPHS: Record<string, AgentWorkflow> = {
  join: defineWorkflow({ id: "join", name: "join",
    steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), ask(), decisionStep("b"), decisionStep("c"), outputStep("post")],
    edges: [edge("input", "pre"), edge("input", "d"), edge("pre", "ask"), edge("ask", "b"), edge("ask", "c"), edge("b", "post"), edge("c", "post"), edge("d", "post")] }).workflow,
  // input > body > ask (asked once per pass) > gate > out, with a loop edge gate > body that is taken until its 3 passes are spent.
  loop: defineWorkflow({ id: "loop", name: "loop",
    steps: [inputStep("input"), decisionStep("body"), ask(), decisionStep("gate"), outputStep("out")],
    edges: [edge("input", "body"), edge("body", "ask"), edge("ask", "gate"), edge("gate", "out"), edge("gate", "body", { until: { path: "output", equals: "stop" }, maxPasses: 3 })] }).workflow
};
const CASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["join", []], ["join", ["pre"]], ["join", ["b"]], ["join", ["b", "c"]],
  ["loop", []], ["loop", ["body"]], ["loop", ["gate"]], ["loop", ["body", "gate"]]
];

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });
const askKey = (graph: string, pass: number) => (graph === "loop" ? `ask#pass${pass}` : "ask");

function record(run: AgentWorkflowRunOutput, after: number): unknown {
  const last = run.checkpoints.at(-1)!;
  return {
    status: run.status,
    steps: run.steps.filter((step) => step.superstep > after).map((step) => [step.superstep, step.nodeId, step.status, step.waiting?.resumeKey ?? null]),
    last: { phase: last.phase, superstep: last.superstep, next: [...last.nextNodeIds].sort(), completed: [...last.completedNodeIds].sort(), scheduled: [...last.scheduledNodeIds].sort(), matched: [...last.matchedEdgeIds].sort() }
  };
}

/** Resume with no answer, then with answers one wait at a time until the run ends, and record every run. */
async function sequence(graph: string, extras: readonly string[]): Promise<unknown[]> {
  const workflow = GRAPHS[graph]!;
  const first = await runner().run(workflow, { input: { question: "go?" } });
  const waiting = [...first.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.join() === "ask") ?? first.checkpoints.at(-1)!;
  const start: AgentWorkflowCheckpoint = { ...copy(waiting), id: `plain-${extras.join("-")}`, nextNodeIds: ["ask", ...extras] };
  const records: unknown[] = [];
  let run = await runner().resume(workflow, { input: { question: "go?" } }, { checkpoint: start, previousCheckpoints: [...first.checkpoints.slice(0, -1), start] });
  records.push(record(run, start.superstep));
  for (let made = 1; run.status === "waiting" && made < 12; made += 1) {
    const key = run.steps.filter((step) => step.status === "waiting").at(-1)!.waiting!.resumeKey ?? askKey(graph, made);
    const resumed = await runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: { [key]: "ans" } } },
      { checkpoint: copy(run.checkpoints.at(-1)!), previousCheckpoints: run.checkpoints, previousSteps: run.steps });
    records.push(record(resumed, run.checkpoints.at(-1)!.superstep));
    run = resumed;
  }
  return records;
}

const GOLDEN = fileURLToPath(new URL("./workflow-goto-plain-resume.golden.json", import.meta.url));

describe("a plain resume of a checkpoint with no gotoRuns", () => {
  it.each(CASES.map(([graph, extras]) => [`${graph}: next ask${extras.map((node) => `+${node}`).join("")}`, graph, extras] as const))("%s resumes as before the goto options", async (label, graph, extras) => {
    const records = await sequence(graph, extras);
    const target = process.env.OMEGA_GOTO_PLAIN_RECORD;
    if (target !== undefined) {
      let all: Record<string, unknown> = {};
      try { all = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>; } catch { /* a new file */ }
      all[label] = records;
      writeFileSync(target, JSON.stringify(all, null, 1));
      return;
    }
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>;
    expect(records).toEqual(golden[label]);
  });
});
