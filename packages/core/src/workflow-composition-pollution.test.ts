import { describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { WorkflowLoopTracker } from "./workflow-loop-runtime.js";
import type { AgentWorkflow } from "./workflow.js";

const graph: AgentWorkflow = {
  id: "poll", name: "Poll", nodes: [{ id: "poll", kind: "input" }],
  edges: [{ id: "again", source: "poll", target: "poll", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } }]
};

describe("composed workflow own-field boundaries", () => {
  it("does not restore an inherited loop status, but keeps an own stored status", () => {
    const inherited = Object.create({ status: "exited" }) as { pass: number };
    inherited.pass = 2;
    const absent = WorkflowLoopTracker.create(graph, { loops: { again: inherited } });
    expect(absent?.summaries()[0]).toMatchObject({ pass: 2, status: "pending" });
    const own = WorkflowLoopTracker.create(graph, { loops: { again: { pass: 2, status: "running" } } });
    expect(own?.summaries()[0]).toMatchObject({ pass: 2, status: "running" });
  });

  it("a hook without edited arguments cannot inherit them from Object.prototype", async () => {
    const seen: unknown[] = [];
    const save = tool({ name: "save", description: "Record the title.", inputSchema: { title: "string" },
      execute: ({ title }: { title: string }) => { seen.push(title); return title; } });
    const workflow = defineWorkflow({ id: "own-arguments", name: "Own arguments",
      steps: [inputStep("input"), toolStep("save", save, { arguments: { title: "original" } }), outputStep("out")] });
    const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "arguments");
    try {
      const run = await app.runWorkflow(workflow, "go", { stepHooks: { beforeToolNode: () => {
        Object.defineProperty(Object.prototype, "arguments", { configurable: true, writable: true, value: { title: "inherited" } });
        return {};
      } } });
      expect(run.status).toBe("succeeded");
      expect(seen).toEqual(["original"]);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "arguments");
      else Object.defineProperty(Object.prototype, "arguments", previous);
    }
  });
});
