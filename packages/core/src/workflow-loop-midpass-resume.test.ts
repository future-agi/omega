// C02145: distinguish replaying a completed step in this pass from executing it in the next pass.
import { describe, expect, it } from "vitest";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import {
  AgentWorkflowRunner,
  validateAgentWorkflow,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "./workflow.js";

const body = ["a", "b", "c"] as const;
const workflow: AgentWorkflow = {
  id: "midpass-resume", name: "Mid-pass resume", entryNodeIds: ["in"],
  nodes: [
    { id: "in", kind: "input" },
    ...body.map((id) => ({ id, kind: "tool" as const, config: { tool: "record_step", arguments: { id } } })),
    { id: "out", kind: "output" }
  ],
  edges: [
    { id: "in-a", source: "in", target: "a" },
    { id: "a-b", source: "a", target: "b" },
    { id: "b-c", source: "b", target: "c" },
    { id: "again", source: "c", target: "a", loop: { until: { path: "output.content.stop", equals: true }, maxPasses: 3 } },
    { id: "c-out", source: "c", target: "out", kind: "fallback" }
  ]
};

// The only state shared by the two runners is an observable side-effect journal, not runtime state.
function recordingRunner(sideEffects: string[], untilPass: number | null) {
  const passes = new Map<string, number>();
  const starts: string[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.kind !== "workflow.step.started" || event.nodeId === undefined) return;
    starts.push(event.nodeId);
    const pass = event.loopPasses?.find((item) => item.edgeId === "again")?.pass;
    if (pass !== undefined) passes.set(event.nodeId, pass);
  };
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "record_step", description: "Append a step execution to the test journal.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute(input) {
        const id = String(input.id);
        const pass = passes.get(id);
        sideEffects.push(`${id}:${pass}`);
        return { stop: id === "c" && pass === untilPass };
      }
    }))
  });
  return { runtime, onEvent, starts };
}

const cases = [
  ...[1, 2, 3].flatMap((pausePass) => ["a", "b"].map((pauseAfter) => ({ pausePass, pauseAfter, untilPass: null as number | null }))),
  ...["a", "b"].map((pauseAfter) => ({ pausePass: 2, pauseAfter, untilPass: 2 }))
];

describe("bounded-loop resume from a genuine mid-pass checkpoint", () => {
  it.each(cases)("does not repeat completed steps after $pauseAfter in pass $pausePass (until=$untilPass)", async ({ pausePass, pauseAfter, untilPass }) => {
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    const sideEffects: string[] = [];
    const first = recordingRunner(sideEffects, untilPass);
    const paused = await new AgentWorkflowRunner({
      runtime: first.runtime,
      onEvent: first.onEvent,
      breakpoints: () => sideEffects.includes(`${pauseAfter}:${pausePass}`) ? { after: [pauseAfter] } : {}
    }).run(workflow, { input: "go" });

    expect(paused.status).toBe("waiting");
    expect(paused.output).toMatchObject({ waiting: { kind: "breakpoint", after: [pauseAfter] } });
    const checkpoint = JSON.parse(JSON.stringify(paused.checkpoints.at(-1))) as AgentWorkflowCheckpoint;
    const finishedBody = pauseAfter === "a" ? ["a"] : ["a", "b"];
    expect(checkpoint.phase).toBe("after_superstep");
    expect(checkpoint.completedNodeIds).toEqual(["in", ...finishedBody]);
    expect(checkpoint.scheduledNodeIds).toEqual(["in", ...finishedBody]);
    expect(checkpoint.nextNodeIds).toEqual([pauseAfter === "a" ? "b" : "c"]);
    expect(checkpoint.state.loops).toMatchObject({ again: { pass: pausePass, maxPasses: 3, status: "running" } });

    const finalPass = untilPass ?? 3;
    const expected = Array.from({ length: finalPass }, (_, index) => body.map((id) => `${id}:${index + 1}`)).flat();
    const boundary = (pausePass - 1) * body.length + finishedBody.length;
    expect(sideEffects).toEqual(expected.slice(0, boundary));
    const beforeResume = sideEffects.length;
    const fresh = recordingRunner(sideEffects, untilPass);
    // No previousSteps, previousCheckpoints or first-run runtime is supplied: use only serialized state.
    const resumed = await new AgentWorkflowRunner({ runtime: fresh.runtime, onEvent: fresh.onEvent })
      .resume(workflow, { input: "go" }, { checkpoint });

    expect(resumed.status).toBe("succeeded");
    expect(sideEffects.slice(beforeResume)).toEqual(expected.slice(boundary));
    expect(sideEffects).toEqual(expected);
    expect(fresh.starts).toEqual([...expected.slice(boundary).map((entry) => entry.split(":")[0]), "out"]);
    // A duplicate within a pass would appear twice even if a later pass were accidentally skipped.
    const counts = Object.fromEntries(expected.map((entry) => [entry, sideEffects.filter((effect) => effect === entry).length]));
    expect(counts).toEqual(Object.fromEntries(expected.map((entry) => [entry, 1])));
    expect(resumed.steps.filter((step) => body.some((id) => id === step.nodeId))
      .map((step) => `${step.nodeId}:${step.loopPasses?.[0]?.pass}`)).toEqual(expected);
    expect(resumed.stopReason).toMatchObject({
      kind: "finished",
      loops: [{ edgeId: "again", pass: finalPass, status: "exited", exit: { pass: finalPass, reason: untilPass === null ? "max_passes" : "until_met" } }]
    });
  });
});
