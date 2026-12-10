import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, tool, toolStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflowCheckpoint, type AgentWorkflowStreamEvent } from "./workflow.js";
import { workflowRunBreakpointPause } from "./workflow-breakpoints.js";

const input = { value: "original" };
const breakpoints = { after: ["publish"] };
const receipt = { ok: true, content: { published: "original", sequence: 1 } };

function fixture() {
  const calls: string[] = [];
  const publish = tool({
    name: "publish_value", description: "Record the input and return a receipt.", inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => ({ published: value, sequence: calls.push(value) })
  });
  const workflow = defineWorkflow({
    id: "terminal-breakpoint", name: "Terminal breakpoint", outputNodeId: "publish",
    steps: [inputStep("start"), toolStep("publish", publish, { arguments: { value: "{{input.value}}" } })],
    edges: [{ id: "start-publish", source: "start", target: "publish" }]
  });
  return { calls, publish, workflow };
}

describe("after-terminal workflow breakpoints", () => {
  it("reports the completed terminal step through the breakpoint run, stream and trace APIs", async () => {
    const { workflow, calls } = fixture();
    const trace = new InMemoryTraceSink();
    const events: AgentWorkflowStreamEvent[] = [];
    const paused = await createOmega({ trace }).runWorkflow(workflow, input, {
      breakpoints, onEvent: (event) => { events.push(event); }
    });
    expect(paused.status).toBe("waiting");
    expect(calls).toEqual(["original"]);
    expect(paused.steps.at(-1)).toMatchObject({ nodeId: "publish", status: "succeeded", output: receipt });
    const checkpoint = paused.checkpoints.at(-1)!;
    expect(checkpoint).toMatchObject({
      phase: "after_superstep", superstep: 1, nextNodeIds: [], state: { nodes: { publish: receipt } }
    });
    const pause = { kind: "breakpoint", checkpointId: checkpoint.id, before: [], after: ["publish"], nextNodeIds: [], reason: "Paused after publish." };
    expect(paused.output).toEqual({ waiting: pause });
    expect(workflowRunBreakpointPause(paused)).toEqual(pause);
    expect(events.at(-1)).toMatchObject({ kind: "workflow.waiting", workflowRunId: paused.id, checkpoint, metadata: { breakpoint: pause } });
    expect(trace.events.at(-1)).toMatchObject({ kind: "workflow.waiting", data: pause });
    expect(events.some((event) => event.kind === "workflow.finished" || event.kind === "workflow.failed")).toBe(false);
  });

  it("resumes exactly once with the saved output and matches completion without a breakpoint", async () => {
    const control = fixture();
    const direct = await createOmega().runWorkflow(control.workflow, input);
    expect(direct.status).toBe("succeeded");
    expect(control.calls).toEqual(["original"]);
    expect(direct.output).toMatchObject(receipt);
    expect(direct.checkpoints.map((cp) => cp.phase)).toEqual(["after_superstep", "after_superstep", "finished"]);
    expect(workflowRunBreakpointPause(direct)).toBeUndefined();

    const { workflow, calls } = fixture();
    const app = createOmega();
    const paused = await app.runWorkflow(workflow, input, { breakpoints });
    expect(paused.status).toBe("waiting");
    const resumed = await app.resumeWorkflow(workflow, input, {
      breakpoints, checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(workflowRunBreakpointPause(resumed)).toBeUndefined();
    expect(resumed.output).toEqual(paused.steps.at(-1)!.output);
    expect(resumed.output).toMatchObject(receipt);
    expect(resumed.steps).toEqual(paused.steps);
    expect(calls).toEqual(["original"]);
    expect(resumed.supersteps).toBe(direct.supersteps);
    expect(resumed.checkpoints.map((cp) => cp.phase)).toEqual(direct.checkpoints.map((cp) => cp.phase));
  });

  it("restarts a fresh runner from the terminal checkpoint persisted at exit", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-after-terminal-"));
    try {
      const file = path.join(dir, "checkpoint.json");
      const { workflow, publish, calls } = fixture();
      const runtime = new OmegaRuntime();
      runtime.tools.register(publish);
      const paused = await new AgentWorkflowRunner({
        runtime, breakpoints, durability: "exit", onCheckpoint: (cp) => writeFile(file, JSON.stringify(cp))
      }).run(workflow.workflow, { input });
      expect(paused.status).toBe("waiting");
      const checkpoint = JSON.parse(await readFile(file, "utf8")) as AgentWorkflowCheckpoint;
      expect(checkpoint).toMatchObject({ id: paused.checkpoints.at(-1)!.id, phase: "after_superstep", nextNodeIds: [], state: { nodes: { publish: receipt } } });

      // No original runtime, registered tool or step history is available to this runner.
      const resumed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime(), breakpoints }).resume(workflow.workflow, { input }, { checkpoint });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.output).toEqual(paused.steps.at(-1)!.output);
      expect(resumed.steps.map((step) => step.nodeId)).toEqual(["start", "publish"]);
      expect(resumed.checkpoints.at(-1)?.phase).toBe("finished");
      expect(calls).toEqual(["original"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
