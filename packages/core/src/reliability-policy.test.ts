import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  reliabilityFailsFast,
  reliabilityPolicyCanHalt,
  resolveReliabilityDisposition,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

describe("reliability policy (omega-reliability-policy/v0)", () => {
  it("resolves per-tool, then default, then forgiving", () => {
    expect(resolveReliabilityDisposition("x")).toBe("forgiving"); // no policy
    expect(resolveReliabilityDisposition("x", { default: "fail_fast" })).toBe("fail_fast");
    expect(resolveReliabilityDisposition("x", { default: "fail_fast", perTool: { x: "forgiving" } })).toBe("forgiving");
    expect(resolveReliabilityDisposition("y", { perTool: { x: "fail_fast" } })).toBe("forgiving"); // default forgiving
    expect(reliabilityFailsFast("fail_fast")).toBe(true);
    expect(reliabilityFailsFast("forgiving")).toBe(false);
  });

  it("the canHalt fast-path is false for absent/purely-forgiving policies (byte-identical guard)", () => {
    expect(reliabilityPolicyCanHalt(undefined)).toBe(false);
    expect(reliabilityPolicyCanHalt({})).toBe(false);
    expect(reliabilityPolicyCanHalt({ default: "forgiving", perTool: { a: "forgiving" } })).toBe(false);
    expect(reliabilityPolicyCanHalt({ default: "fail_fast" })).toBe(true);
    expect(reliabilityPolicyCanHalt({ perTool: { a: "fail_fast" } })).toBe(true);
  });
});

// A provider that calls a tool on turn 1, then says "Done." on turn 2.
class CallThenDoneProvider implements ModelProvider {
  readonly id = "rel-batch";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return { content: "Calling.", toolCalls: [{ id: "t1", name: "flaky", arguments: {} }] };
    }
    return { content: "Done." };
  }
  // satisfy ModelRequest usage without referencing it
  _r?: ModelRequest;
}

const failingToolRegistry = () =>
  new ToolRegistry().register(
    defineTool({
      name: "flaky",
      description: "A tool that returns an error result.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      // returning ok:false via the tool error channel: throw is caught by the registry into ok:false
      execute: () => {
        throw new Error("upstream 503");
      }
    })
  );

const relAgent = (policy?: AgentSpec["reliabilityPolicy"]): AgentSpec => ({
  id: "rel_agent",
  name: "Reliability Agent",
  instructions: "Use the tool.",
  model: "rel-batch",
  tools: ["flaky"],
  sandbox: { mode: "none" },
  ...(policy ? { reliabilityPolicy: policy } : {})
});

describe("reliability policy in the runtime", () => {
  it("is byte-identical FORGIVING by default: a failed tool is fed back and the run continues", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new CallThenDoneProvider()),
      tools: failingToolRegistry()
    });
    const output = await runtime.run(relAgent(), { input: "go" });
    expect(output.reliabilitySignals).toBeUndefined();
    expect(output.content).toBe("Done."); // reached turn 2 (continued past the failed tool)
    expect(output.toolResults[0]?.ok).toBe(false);
  });

  it("HALTS the turn on a fail_fast tool error and surfaces a reliability signal + trace", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new CallThenDoneProvider()),
      tools: failingToolRegistry(),
      trace
    });
    const output = await runtime.run(relAgent({ perTool: { flaky: "fail_fast" } }), { input: "go" });
    expect(output.reliabilitySignals?.length).toBe(1);
    expect(output.reliabilitySignals?.[0]).toMatchObject({
      protocol: "omega-reliability-policy/v0",
      toolName: "flaky",
      disposition: "fail_fast"
    });
    expect(output.content).toBe("Calling."); // halted on turn 1 — never reached the turn-2 "Done."
    expect(trace.events.map((e) => e.kind)).toContain("tool.reliability.applied");
  });
});
