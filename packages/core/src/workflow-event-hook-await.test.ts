// The runner awaits its event hook (`onEvent`) before it takes the next step, so a host whose
// recorder is asynchronous (a network database) can store each event before the run moves past it.
import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { functionModel } from "./testing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent } from "./workflow.js";

function runtime() {
  return new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(functionModel({
      id: "unused",
      respond: () => { throw new Error("Pass-through routing must not call a model."); }
    }))
  });
}

function chain(count: number): AgentWorkflow {
  const nodes = Array.from({ length: count }, (_, index) => ({
    id: `n${index}`,
    kind: index === 0 ? "input" as const : index === count - 1 ? "output" as const : "decision" as const
  }));
  return {
    id: "event-hook-await", name: "Event hook await", entryNodeIds: ["n0"], outputNodeId: `n${count - 1}`,
    nodes, edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: `n${index}`, target: node.id }))
  };
}

const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
const label = (event: AgentWorkflowStreamEvent) => `${event.kind}:${event.nodeId ?? ""}`;

describe("the runner awaits its event hook", () => {
  it("awaits an async event hook before the next step", async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hookEntered = false;
    const run = new AgentWorkflowRunner({
      runtime: runtime(),
      async onEvent(event) {
        if (event.kind === "workflow.step.finished" && event.nodeId === "n1") {
          hookEntered = true;
          await gate; // a slow store write
          log.push("n1-recorded");
          return;
        }
        log.push(label(event));
      }
    }).run(chain(4), { input: "x" });
    while (!hookEntered) await macrotask();
    await macrotask();
    // The write is still pending: no later step may have started.
    expect(log.some((entry) => entry.endsWith(":n2"))).toBe(false);
    release();
    await run;
    const recorded = log.indexOf("n1-recorded");
    const nextStarted = log.findIndex((entry) => entry === "workflow.step.started:n2");
    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(nextStarted).toBeGreaterThan(recorded);
  });

  it("a rejected event hook fails the step, so the run does not continue past an unrecorded event", async () => {
    const seen: string[] = [];
    const result = await new AgentWorkflowRunner({
      runtime: runtime(),
      async onEvent(event) {
        seen.push(label(event));
        if (event.kind === "workflow.step.finished" && event.nodeId === "n1") {
          await macrotask();
          throw new Error("event store unavailable");
        }
      }
    }).run(chain(4), { input: "x" }).then((output) => ({ output }), (error: unknown) => ({ error }));
    const failed = "error" in result || (result.output.status !== "succeeded");
    expect(failed).toBe(true);
    expect(seen).not.toContain("workflow.step.started:n2");
  });

  it("a synchronous event hook behaves as before", async () => {
    const seen: string[] = [];
    const output = await new AgentWorkflowRunner({ runtime: runtime(), onEvent: (event) => { seen.push(label(event)); } })
      .run(chain(4), { input: "x" });
    expect(output.status).toBe("succeeded");
    expect(seen[0]).toBe("workflow.started:");
    expect(seen.filter((entry) => entry.startsWith("workflow.step.started")).length).toBe(4);
    expect(seen.at(-1)).toMatch(/^workflow\.(completed|finished)/u);
  });
});
