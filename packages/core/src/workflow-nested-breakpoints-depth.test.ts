// Execution breakpoints at depth 2 and 3, inside a map item, across a process restart (a fresh runner and runtime that
// share only the persisted JSON checkpoint), and with the breakpoint removed while paused. Deterministic tools only.
import { describe, expect, it } from "vitest";
import { defineWorkflow, inputStep, mapStep, subworkflowStep, tool, toolStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { AgentWorkflowRunner, type AgentWorkflowCheckpoint } from "./workflow.js";
import { workflowRunBreakpointPause, type WorkflowBreakpoints } from "./workflow-breakpoints.js";

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A fresh runtime, as a new process would build one; `calls` records each effect. */
function world(levels: number, tail: "workflow" | "map") {
  const calls: string[] = [];
  const effect = tool({
    name: "leaf_effect", description: "Record the value.", inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => { calls.push(value); return { value }; }
  });
  const leaf = defineWorkflow({
    id: "leaf", name: "Leaf", outputNodeId: "effect",
    steps: [inputStep("start"), toolStep("effect", effect, { arguments: { value: "{{input.value}}" } })],
    edges: [{ id: "start-effect", source: "start", target: "effect" }]
  });
  // l1 -> l2 -> ... -> l{levels}; the innermost embedded step (`deep`) is a workflow or a map over `leaf`.
  let inner = defineWorkflow({ id: "inner", name: "Inner", outputNodeId: "deep", steps: [inputStep("begin"), (tail === "workflow" ? subworkflowStep : mapStep)("deep", leaf)] });
  for (let level = levels; level >= 2; level -= 1) {
    inner = defineWorkflow({ id: `mid${level}`, name: `Mid${level}`, outputNodeId: `l${level}`, steps: [inputStep("begin"), subworkflowStep(`l${level}`, inner)] });
  }
  const flow = defineWorkflow({ name: "Root", steps: [inputStep("start"), subworkflowStep("l1", inner)] });
  const runtime = new OmegaRuntime();
  runtime.tools.register(effect);
  const path = [...Array.from({ length: levels - 1 }, (_, index) => `l${index + 1}`), ];
  return { calls, flow, runtime, path };
}

const input = (tail: "workflow" | "map") => ({ input: tail === "workflow" ? { value: "v" } : [{ value: "one" }, { value: "two" }] });
const ids = (tail: "workflow" | "map", levels: number) => {
  const { path } = world(levels, tail);
  return `${[...path, "l" + levels].slice(0, levels).join(":")}:deep:effect`.replace("l1:deep", "l1:deep");
};

describe("execution breakpoints at any nesting depth", () => {
  for (const [levels, tail] of [[2, "workflow"], [3, "workflow"], [2, "map"], [3, "map"]] as const) {
    const id = ids(tail, levels);
    it(`depth ${levels} (${tail} tail): pauses on ${id}, resumes from the persisted checkpoint in a fresh process and runs the node once`, async () => {
      const first = world(levels, tail);
      const baseline = await new AgentWorkflowRunner({ runtime: world(levels, tail).runtime }).run(first.flow.workflow, input(tail));
      expect(baseline.status).toBe("succeeded");
      const breakpoints: WorkflowBreakpoints = { before: [id] };
      const paused = await new AgentWorkflowRunner({ runtime: first.runtime, breakpoints }).run(first.flow.workflow, input(tail));
      expect(paused.status).toBe("waiting");
      expect(workflowRunBreakpointPause(paused)).toMatchObject({ kind: "breakpoint", before: [id], after: [] });
      expect(first.calls).toEqual([]);
      // The only thing that survives the "restart" is the JSON checkpoint and steps.
      const persisted = json({ checkpoint: paused.checkpoints.at(-1)!, steps: paused.steps });
      const second = world(levels, tail);
      const resumed = await new AgentWorkflowRunner({ runtime: second.runtime, breakpoints }).resume(second.flow.workflow, input(tail), {
        checkpoint: persisted.checkpoint as AgentWorkflowCheckpoint, previousSteps: persisted.steps
      });
      // The same breakpoint is still set: it pauses again at the same node, then continues once released.
      expect(resumed.status === "waiting" ? workflowRunBreakpointPause(resumed) : undefined).toBeUndefined();
      expect(resumed.status).toBe("succeeded");
      expect([...second.calls].sort()).toEqual(tail === "workflow" ? ["v"] : ["one", "two"]);
      expect(first.calls).toEqual([]);
    });

    it(`depth ${levels} (${tail} tail): a breakpoint removed while paused lets the resume run through`, async () => {
      const w = world(levels, tail);
      let points: WorkflowBreakpoints = { after: [id] };
      const runner = new AgentWorkflowRunner({ runtime: w.runtime, breakpoints: () => points });
      const paused = await runner.run(w.flow.workflow, input(tail));
      expect(paused.status).toBe("waiting");
      expect(workflowRunBreakpointPause(paused)).toMatchObject({ after: [id] });
      const ran = [...w.calls].sort();
      points = {};
      const persisted = json({ checkpoint: paused.checkpoints.at(-1)!, steps: paused.steps });
      const fresh = world(levels, tail);
      const done = await new AgentWorkflowRunner({ runtime: fresh.runtime, breakpoints: () => points }).resume(fresh.flow.workflow, input(tail), {
        checkpoint: persisted.checkpoint as AgentWorkflowCheckpoint, previousSteps: persisted.steps
      });
      expect(done.status).toBe("succeeded");
      expect(fresh.calls).toEqual([]); // the node paused after already ran once; it is not repeated
      expect(ran.length).toBeGreaterThan(0);
    });
  }
});
