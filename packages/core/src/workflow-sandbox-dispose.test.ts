import { afterEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createSandbox,
  defineTool,
  registerRemoteSandboxProvider,
  type AgentSpec,
  type AgentWorkflow,
  type Sandbox,
  type SandboxPolicy
} from "./index.js";
import { scriptedModel } from "./testing.js";

const unregister: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of unregister.splice(0).reverse()) cleanup();
});

const policy: SandboxPolicy = { mode: "remote", provider: "e2b" };
const workflow: AgentWorkflow = {
  id: "sandbox-disposal",
  name: "Sandbox disposal",
  entryNodeIds: ["step"],
  outputNodeId: "final",
  nodes: [
    { id: "step", kind: "tool", config: { tool: "probe", sandbox: { mode: "remote", provider: "e2b" } } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.step.content" } }
  ],
  edges: [{ id: "step-final", source: "step", target: "final" }]
};

function fixture(options: {
  customFactory?: boolean;
  disposeSandboxAfterRun?: boolean;
  toolFails?: boolean;
  disposeFails?: boolean;
} = {}) {
  const calls = { create: 0, run: 0, dispose: 0 };
  // A registered in-memory provider, not an E2B client: no paid machine or credentials.
  unregister.push(registerRemoteSandboxProvider("e2b", () => {
    calls.create += 1;
    const sandbox: Sandbox = {
      mode: "remote",
      async run() {
        calls.run += 1;
        return { exitCode: 0, stdout: "probe output", stderr: "", timedOut: false, timeoutMs: 1000 };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        calls.dispose += 1;
        if (options.disposeFails) throw new Error("probe cleanup failed");
      }
    };
    return sandbox;
  }));
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    autoTracing: false,
    trace,
    providers: new ProviderRegistry().register(scriptedModel({
      id: "sandbox-probe",
      turns: [{ content: "", toolCalls: [{ id: "probe-call", name: "probe", arguments: {} }] }, "done"]
    })),
    tools: new ToolRegistry().register(defineTool({
      name: "probe",
      description: "Exercise the sandbox owned by this tool execution.",
      inputSchema: { type: "object", properties: {} },
      async execute(_input, context) {
        const result = await context.sandbox.run({ command: "probe" });
        if (options.toolFails) throw new Error("probe tool failed");
        return { stdout: result.stdout };
      }
    })),
    ...(options.customFactory ? { sandboxFactory: () => createSandbox(policy) } : {}),
    ...(options.disposeSandboxAfterRun !== undefined ? { disposeSandboxAfterRun: options.disposeSandboxAfterRun } : {})
  });
  return { calls, runtime, trace, run: () => new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" }) };
}

describe("workflow tool sandbox ownership", () => {
  it("1 disposes a default-factory remote sandbox exactly once after success", async () => {
    const probe = fixture();
    const result = await probe.run();
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ stdout: "probe output" });
    expect(probe.calls).toEqual({ create: 1, run: 1, dispose: 1 });
  });

  it("2 disposes after a tool error and preserves that error even if cleanup fails", async () => {
    for (const disposeFails of [false, true]) {
      const probe = fixture({ toolFails: true, disposeFails });
      const result = await probe.run();
      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: "probe tool failed" });
      expect(result.steps.find((step) => step.nodeId === "step")?.error).toBe("probe tool failed");
      expect(probe.calls).toEqual({ create: 1, run: 1, dispose: 1 });
      if (disposeFails) {
        expect(probe.trace.events).toContainEqual(expect.objectContaining({
          kind: "workflow.step.failed",
          data: expect.objectContaining({ nodeId: "step", stage: "sandbox_cleanup", error: "workflow tool sandbox cleanup failed; sandbox resources may remain" })
        }));
      }
    }
  });

  it("3 leaves custom-factory remote sandboxes caller-owned without disposal opt-in", async () => {
    for (const toolFails of [false, true]) {
      const probe = fixture({ customFactory: true, toolFails });
      const result = await probe.run();
      expect(result.status).toBe(toolFails ? "failed" : "succeeded");
      expect(probe.calls).toEqual({ create: 1, run: 1, dispose: 0 });
    }
  });

  it("4 disposes custom-factory remote sandboxes exactly once when opted in", async () => {
    for (const toolFails of [false, true]) {
      const probe = fixture({ customFactory: true, disposeSandboxAfterRun: true, toolFails });
      const result = await probe.run();
      expect(result.status).toBe(toolFails ? "failed" : "succeeded");
      expect(probe.calls).toEqual({ create: 1, run: 1, dispose: 1 });
    }
  });

  it("5 preserves ordinary runtime.run ownership and disposal behavior", async () => {
    const agent: AgentSpec = {
      id: "sandbox-probe-agent", name: "Sandbox probe", instructions: "Run the probe.",
      model: "sandbox-probe", tools: ["probe"], sandbox: policy
    };
    for (const options of [{}, { customFactory: true }, { customFactory: true, disposeSandboxAfterRun: true }]) {
      const probe = fixture(options);
      const result = await probe.runtime.run(agent, { input: "go" });
      expect(result.content).toBe("done");
      expect(probe.calls).toEqual({ create: 1, run: 1, dispose: options.customFactory && !options.disposeSandboxAfterRun ? 0 : 1 });
    }
  });

  it("6 continues to report cleanup failure when the tool itself succeeded", async () => {
    const probe = fixture({ customFactory: true, disposeSandboxAfterRun: true, disposeFails: true });
    const result = await probe.run();
    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: "probe cleanup failed" });
    expect(probe.calls).toEqual({ create: 1, run: 1, dispose: 1 });
  });
});
