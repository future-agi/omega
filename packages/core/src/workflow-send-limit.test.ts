import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { createOmega } from "./framework.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent } from "./workflow.js";

const api = () => import(/* @vite-ignore */ "./workflow.js");

function items(count: number, node = "worker") {
  return Array.from({ length: count }, (_, i) => ({ node, input: { i } }));
}

function fixture(send: JsonValue) {
  let routerCalls = 0;
  const tools = new ToolRegistry().register(defineTool({ returnsCommand: true,
    name: "route-items",
    description: "Return deterministic Send items without a provider.",
    inputSchema: { type: "object" },
    execute() { routerCalls += 1; return { omegaCommand: { send } }; }
  }));
  const workflow: AgentWorkflow = {
    id: "send-items",
    name: "Send items",
    entryNodeIds: ["router"],
    outputNodeId: "join",
    nodes: [
      { id: "router", kind: "tool", config: { tool: "route-items", arguments: {}, retry: { maxAttempts: 3 } } },
      { id: "worker", kind: "decision" },
      { id: "other", kind: "decision" },
      { id: "archive", kind: "decision" },
      { id: "join", kind: "output" }
    ],
    edges: [
      { id: "router-worker", source: "router", target: "worker" },
      { id: "router-other", source: "router", target: "other" },
      { id: "worker-join", source: "worker", target: "join" },
      { id: "other-join", source: "other", target: "join" }
    ]
  };
  return { tools, workflow, routerCalls: () => routerCalls };
}

function twoRouters(perRouter: number) {
  const tools = new ToolRegistry();
  for (const name of ["a", "b"]) {
    tools.register(defineTool({ returnsCommand: true,
      name: `route-${name}`, description: "Return Send items.", inputSchema: { type: "object" },
      execute() { return { omegaCommand: { send: items(perRouter, `worker-${name}`) } }; }
    }));
  }
  const workflow: AgentWorkflow = {
    id: "two-routers",
    name: "Two routers",
    entryNodeIds: ["router-a", "router-b"],
    outputNodeId: "join",
    nodes: [
      { id: "router-a", kind: "tool", config: { tool: "route-a", arguments: {} } },
      { id: "router-b", kind: "tool", config: { tool: "route-b", arguments: {} } },
      { id: "worker-a", kind: "decision" },
      { id: "worker-b", kind: "decision" },
      { id: "join", kind: "output" }
    ],
    edges: [
      { id: "ra-wa", source: "router-a", target: "worker-a" },
      { id: "rb-wb", source: "router-b", target: "worker-b" },
      { id: "wa-join", source: "worker-a", target: "join" },
      { id: "wb-join", source: "worker-b", target: "join" }
    ]
  };
  return { tools, workflow };
}

const sendSteps = (result: { steps: readonly { nodeId: string }[] }) => result.steps.filter((step) => step.nodeId.startsWith("send:"));

describe("workflow Send width cap (maxSendItems)", () => {
  it("Send items at maxSendItems run as instances and one more item is refused", async () => {
    expect(typeof (await api()).WorkflowSendLimitError).toBe("function");
    const ok = fixture(items(3));
    const done = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: ok.tools }), maxSendItems: 3 }).run(ok.workflow, { input: null });
    expect(done.status).toBe("succeeded");
    expect(sendSteps(done)).toHaveLength(3);
    expect(done.output).toEqual({ inputs: items(3).map((item) => item.input) });

    const over = fixture(items(4));
    const failed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: over.tools }), maxSendItems: 3 }).run(over.workflow, { input: null });
    expect(failed.status).toBe("failed");
    const error = (failed.output as JsonObject).error;
    expect(error).toBe(new (await api()).WorkflowSendLimitError(3, 4).message);
    expect(error).toContain("4 > 3");
  });

  it("a refused Send reserves no instance: no step, checkpoint or retry carries one", async () => {
    const { tools, workflow, routerCalls } = fixture(items(5));
    const started: string[] = [];
    const result = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools }), maxSendItems: 2,
      onEvent(event: AgentWorkflowStreamEvent) { if (event.kind === "workflow.step.started" && event.nodeId !== undefined) started.push(event.nodeId); }
    }).run(workflow, { input: null });
    expect(result.status).toBe("failed");
    expect(routerCalls()).toBe(1);
    expect(sendSteps(result)).toHaveLength(0);
    expect(JSON.stringify(result.checkpoints)).not.toContain("send:");
    expect(started.filter((id) => id.startsWith("send:"))).toEqual([]);
  });

  it("the cap counts Send items from sibling routers in one superstep", async () => {
    const { tools, workflow } = twoRouters(2);
    const refused = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxSendItems: 3 }).run(workflow, { input: null });
    expect(refused.status).toBe("failed");
    expect(sendSteps(refused)).toHaveLength(0);
    const admitted = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxSendItems: 4 }).run(workflow, { input: null });
    expect(admitted.status).toBe("succeeded");
    expect(sendSteps(admitted)).toHaveLength(4);
  });

  it("without maxSendItems the default cap admits 1000 Send items and refuses 1001", async () => {
    const ok = fixture(items(1000));
    const done = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: ok.tools }) }).run(ok.workflow, { input: null });
    expect(done.status).toBe("succeeded");
    expect(sendSteps(done)).toHaveLength(1000);
    const over = fixture(items(1001));
    const failed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools: over.tools }) }).run(over.workflow, { input: null });
    expect(failed.status).toBe("failed");
    expect((failed.output as JsonObject).error).toContain("1001 > 1000");
  });

  it("WorkflowSendLimitError carries sendLimit and sendItems and is exported from the package index", async () => {
    const { WorkflowSendLimitError } = await api();
    expect(typeof WorkflowSendLimitError).toBe("function");
    const error = new WorkflowSendLimitError(3, 4);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("WorkflowSendLimitError");
    expect(error.sendLimit).toBe(3);
    expect(error.sendItems).toBe(4);
    expect(error.message).toBe("Workflow Send items in one superstep exceed maxSendItems: 4 > 3");
    expect((await import(/* @vite-ignore */ "./index.js")).WorkflowSendLimitError).toBe(WorkflowSendLimitError);

    const { tools, workflow } = fixture([{ node: "worker", input: { secret: "do-not-leak" } }, { node: "worker", input: 2 }]);
    const failed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxSendItems: 1 }).run(workflow, { input: null });
    const message = String((failed.output as JsonObject).error);
    expect(message).not.toContain("worker");
    expect(message).not.toContain("router");
    expect(message).not.toContain("do-not-leak");
  }, 60_000);

  it("maxSendItems must be a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, "3" as unknown as number]) {
      expect(() => new AgentWorkflowRunner({ maxSendItems: bad })).toThrow(TypeError);
      expect(() => new AgentWorkflowRunner({ maxSendItems: bad })).toThrow("maxSendItems must be a positive integer.");
    }
    expect(() => new AgentWorkflowRunner({ maxSendItems: 1 })).not.toThrow();
  });

  it("a child workflow step inherits the runner's maxSendItems", async () => {
    const { tools, workflow: child } = fixture(items(3));
    const parent: AgentWorkflow = {
      id: "parent",
      name: "Parent",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "inner", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
        { id: "out", kind: "output" }
      ],
      edges: [
        { id: "in-inner", source: "in", target: "inner" },
        { id: "inner-out", source: "inner", target: "out" }
      ]
    };
    const failed = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), maxSendItems: 2 }).run(parent, { input: null });
    expect(failed.status).toBe("failed");
    expect(String((failed.output as JsonObject).error)).toContain("3 > 2");
  });

  it("app.runWorkflow forwards maxSendItems", async () => {
    const { tools, workflow } = fixture(items(3));
    const app = createOmega();
    app.tools.register(tools.get("route-items")!);
    const failed = await app.runWorkflow(workflow, null, { maxSendItems: 2 });
    expect(failed.status).toBe("failed");
    const done = await app.runWorkflow(workflow, null, { maxSendItems: 3 });
    expect(done.status).toBe("succeeded");
  });
});
