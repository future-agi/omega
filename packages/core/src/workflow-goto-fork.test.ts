// A fork (a replay with no edit) of the waiting checkpoint a goto-only command left carries the goto's work: the nodes that ran beside the
// wait, the nodes they left ready and the join sources that arrived. Resuming the fork gives what resuming the checkpoint it forked gives,
// beside the one extra ask the replay itself makes. Deterministic: no model, no network.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";
import { GRAPHS } from "./workflow-goto-oracle-rows.test.js";

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });
const input = { input: { question: "go?" } };

interface Line { run: AgentWorkflowRunOutput; base: AgentWorkflowCheckpoint; previous: AgentWorkflowCheckpoint[] }

const waitKeys = (run: AgentWorkflowRunOutput): string[] => {
  const top = Math.max(...run.steps.filter((step) => step.status === "waiting").map((step) => step.superstep));
  return run.steps.filter((step) => step.status === "waiting" && step.superstep === top).map((step) => step.waiting!.resumeKey!);
};

async function send(workflow: AgentWorkflow, line: Line, planned: AgentWorkflowCheckpoint, answers: Record<string, string>): Promise<Line> {
  const run = await runner().resume(workflow, { ...input, ...(Object.keys(answers).length === 0 ? {} : { metadata: { workflowResumes: answers } }) },
    { checkpoint: planned, previousCheckpoints: [...line.previous, planned], previousSteps: line.run.steps });
  return { run, base: copy(run.checkpoints.at(-1)!), previous: run.checkpoints.slice(0, -1) };
}

/** The run's first wait, then a goto-only command: the checkpoint it waits at (w2), as a thread command plans it (studio's plannedWithGoto). */
async function afterGoto(workflow: AgentWorkflow, targets: readonly string[]): Promise<Line> {
  const first = await runner().run(workflow, input);
  const before = [...first.checkpoints].reverse().find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.join() === "ask") ?? first.checkpoints.at(-1)!;
  const start: Line = { run: first, base: copy(before), previous: first.checkpoints.slice(0, -1) };
  const added = targets.filter((node) => !before.nextNodeIds.includes(node));
  const planned: AgentWorkflowCheckpoint = { ...copy(before), id: `goto-${targets.join("-")}`, nextNodeIds: [...new Set([...before.nextNodeIds, ...targets])],
    state: { ...before.state, ...(added.length === 0 ? {} : { gotoRuns: added }) } };
  return send(workflow, start, planned, {});
}

/** Answers the first wait, then each wait that follows, until nothing waits; the runs of every step after `fromSteps`. */
async function drained(workflow: AgentWorkflow, line: Line, fromSteps: number): Promise<Record<string, number>> {
  let current = line;
  for (let made = 0; current.run.status === "waiting" && made < 20; made += 1) current = await send(workflow, current, current.base, { [waitKeys(current.run)[0]!]: "ans" });
  const counts: Record<string, number> = {};
  for (const step of current.run.steps.slice(fromSteps)) if (step.status === "succeeded" || step.status === "waiting") counts[step.nodeId] = (counts[step.nodeId] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort());
}

describe("a fork of the checkpoint a goto-only command left", () => {
  it.each([["join", ["pre"]], ["join", ["b"]], ["join", ["post"]], ["join", ["d"]], ["down", ["b"]], ["fanjoin", ["z"]]] as const)("%s, goto %j: the fork resumes as its source does", async (graph, targets) => {
    const workflow = GRAPHS[graph]!;
    const source = await afterGoto(workflow, targets);
    const steps = source.run.steps.length;
    const direct = await drained(workflow, source, steps);
    // The fork replays the waiting checkpoint with no edit: the wait asks again, one superstep later.
    const forked = await send(workflow, source, source.base, {});
    expect(forked.run.status).toBe("waiting");
    const viaFork = await drained(workflow, forked, steps);
    expect({ ...viaFork, ask: (viaFork.ask ?? 0) - 1 }).toEqual(direct);
  });
});
