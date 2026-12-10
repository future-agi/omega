// `pauseAtStart` on a resume: the run stops at the checkpoint it resumed from, before anything it schedules runs, as a
// resumable breakpoint pause (a state write lands as a run that executed nothing); a resume from there runs on.
// No model: tool steps only, one with a recorded side effect.
import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, defineWorkflow, inputStep, OmegaRuntime, outputStep, tool, toolStep } from "./index.js";

function harness() {
  const sent: string[] = [];
  const runtime = new OmegaRuntime();
  runtime.tools.register(tool({
    name: "write_draft", description: "Write a synthetic draft.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => ({ topic, draft: "DRAFT" })
  }));
  runtime.tools.register(tool({
    name: "send_reply", description: "Record a synthetic outbound send.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { sent.push(topic); return { sent: true }; }
  }));
  const workflow = defineWorkflow({
    name: "Draft then send",
    steps: [inputStep("request"), toolStep("draft", "write_draft", { arguments: { topic: "refund" } }),
      toolStep("send", "send_reply", { arguments: { topic: "refund" } }), outputStep("final")]
  }).workflow;
  return { sent, workflow, runner: new AgentWorkflowRunner({ runtime }) };
}

describe("resume with pauseAtStart", () => {
  it("stops at the checkpoint it resumed from with nothing run, as a breakpoint pause; a plain resume from there runs on", async () => {
    const { sent, workflow, runner } = harness();
    const input = { input: "Refund order 42" };
    const first = await runner.run(workflow, input);
    expect(first.status).toBe("succeeded");
    expect(sent).toEqual(["refund"]);
    const at = first.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.includes("send"))!;
    const previousSteps = first.steps.filter((step) => step.superstep <= at.superstep);
    const previousCheckpoints = first.checkpoints.slice(0, first.checkpoints.indexOf(at) + 1);

    const paused = await runner.resume(workflow, input, { checkpoint: at, previousSteps, previousCheckpoints, pauseAtStart: true });
    expect(paused.status).toBe("waiting");
    expect(paused.output).toMatchObject({ waiting: { kind: "breakpoint", checkpointId: at.id, before: ["send"], after: [], nextNodeIds: ["send"] } });
    expect(paused.steps.filter((step) => step.superstep > at.superstep)).toEqual([]);
    expect(paused.checkpoints.at(-1)?.id).toBe(at.id);
    expect(sent).toEqual(["refund"]);

    const resumed = await runner.resume(workflow, input, { checkpoint: at, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.filter((step) => step.superstep > at.superstep).map((step) => step.nodeId)).toEqual(["send", "final"]);
    expect(sent).toEqual(["refund", "refund"]);
  });
});
