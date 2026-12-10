import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type ToolCall,
  type ToolResult
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

const checkoutCalls: ToolCall[] = [
  { id: "charge", name: "charge_card", arguments: {} },
  { id: "ship", name: "ship_order", arguments: {} }
];

function fixture(
  calls: ToolCall[],
  tools: ToolRegistry,
  policy?: AgentSpec["reliabilityPolicy"],
  toolConcurrency = 1,
  trace = new InMemoryTraceSink()
) {
  const provider = scriptedModel({
    id: "fail-fast-siblings",
    turns: [{ content: "", toolCalls: calls }, "Done."]
  });
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools,
    trace
  });
  const agent: AgentSpec = {
    id: "checkout",
    name: "Checkout",
    instructions: "Execute the supplied tool plan.",
    model: provider.id,
    tools: [...new Set(calls.map((call) => call.name))],
    sandbox: { mode: "none" },
    toolConcurrency,
    ...(policy === undefined ? {} : { reliabilityPolicy: policy })
  };
  return { runtime, agent, provider, trace };
}

function checkout(
  policy?: AgentSpec["reliabilityPolicy"],
  toolConcurrency = 1,
  chargeFails = true
) {
  const executed: string[] = [];
  const tools = new ToolRegistry()
    .register(defineTool({
      name: "charge_card",
      description: "Charge the fixture order.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, approval: { mode: "never" } },
      execute: () => {
        executed.push("charge_card");
        if (chargeFails) throw new Error("payment declined");
        return { charged: true };
      }
    }))
    .register(defineTool({
      name: "ship_order",
      description: "Ship the fixture order.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, approval: { mode: "never" } },
      execute: () => {
        executed.push("ship_order");
        return { shipped: true };
      }
    }));
  return { ...fixture(checkoutCalls, tools, policy, toolConcurrency), executed };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("fail_fast stops unstarted sibling tool calls", () => {
  const haltCases: Array<{
    name: string;
    policy: NonNullable<AgentSpec["reliabilityPolicy"]>;
    concurrency: number;
  }> = [
    { name: "per-tool sequential", policy: { perTool: { charge_card: "fail_fast" } }, concurrency: 1 },
    { name: "per-tool serial barriers at higher concurrency", policy: { perTool: { charge_card: "fail_fast" } }, concurrency: 3 },
    { name: "default fail_fast without synthetic sibling signals", policy: { default: "fail_fast" }, concurrency: 1 }
  ];

  it.each(haltCases)("does not ship after a failed charge: $name", async ({ policy, concurrency }) => {
    const { runtime, agent, provider, trace, executed } = checkout(policy, concurrency);
    const observed: ToolResult[] = [];
    const started: string[] = [];
    const settled: string[] = [];
    const output = await runtime.run(agent, { input: "checkout" }, {
      onToolResult: (result) => { observed.push(result); },
      onToolExecutionStarted: (call) => { started.push(call.id); },
      onToolExecutionSettled: (result) => { settled.push(result.id); }
    });

    expect(executed).toEqual(["charge_card"]);
    expect(started).toEqual(["charge"]);
    expect(settled).toEqual(["charge"]);
    expect(provider.calls).toBe(1);
    expect(output.toolResults).toHaveLength(2);
    expect(output.toolResults[0]).toMatchObject({ id: "charge", ok: false, error: "payment declined" });
    expect(output.toolResults[1]).toMatchObject({
      id: "ship",
      name: "ship_order",
      ok: false,
      content: null,
      metadata: { runtimeNotRun: "reliability_fail_fast", failedToolCallId: "charge" }
    });
    expect(output.toolResults[1]?.error).toContain("not run");
    expect(observed).toEqual(output.toolResults);
    const toolMessages = output.messages.filter((message) => message.role === "tool");
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(["charge", "ship"]);
    expect(JSON.parse(toolMessages[1]!.content as string)).toEqual({
      ok: false, error: output.toolResults[1]!.error
    });
    expect(output.reliabilitySignals).toEqual([{
      protocol: "omega-reliability-policy/v0",
      toolCallId: "charge",
      toolName: "charge_card",
      turn: 0,
      disposition: "fail_fast",
      error: "payment declined"
    }]);
    expect(trace.events.filter((event) => event.kind === "tool.reliability.applied")).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "tool.started").map((event) => event.data.callId))
      .toEqual(["charge"]);
    expect(trace.events.filter((event) => event.kind === "tool.finished").map((event) => event.data.callId))
      .toEqual(["charge", "ship"]);
    expect(trace.events.find((event) => event.kind === "tool.finished" && event.data.callId === "ship")?.data)
      .toMatchObject({ ok: false, runtimeNotRun: "reliability_fail_fast", failedToolCallId: "charge" });
  });

  it("settles an in-flight read but skips queued reads and writes after a concurrent fail_fast result", async () => {
    const slowStarted = deferred();
    const releaseSlow = deferred();
    const executed: string[] = [];
    let slowFinished = false;
    const trace = new InMemoryTraceSink();
    const record = trace.record.bind(trace);
    trace.record = (event) => {
      record(event);
      // The queued call settles on both arms: executed on RED, explicitly not run on GREEN.
      // Keep the other lane occupied until then, without sleeps or a wall-clock race.
      if (event.kind === "tool.finished" && event.data.callId === "queued") releaseSlow.resolve();
    };
    const tools = new ToolRegistry()
      .register(defineTool({
        name: "failing_read",
        description: "Fail after the other read is in flight.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => {
          executed.push("failing_read");
          await slowStarted.promise;
          throw new Error("lookup failed");
        }
      }))
      .register(defineTool({
        name: "slow_read",
        description: "An already-running read must be allowed to settle.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => {
          executed.push("slow_read");
          slowStarted.resolve();
          await releaseSlow.promise;
          slowFinished = true;
          return { settled: true };
        }
      }))
      .register(defineTool({
        name: "queued_read",
        description: "A queued read must not start after the failure.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: () => { executed.push("queued_read"); return { read: true }; }
      }))
      .register(defineTool({
        name: "ship_order",
        description: "A queued serial write must not start either.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: false, approval: { mode: "never" } },
        execute: () => { executed.push("ship_order"); return { shipped: true }; }
      }));
    const calls: ToolCall[] = [
      { id: "failed", name: "failing_read", arguments: {} },
      { id: "slow", name: "slow_read", arguments: {} },
      { id: "queued", name: "queued_read", arguments: {} },
      { id: "ship", name: "ship_order", arguments: {} }
    ];
    const { runtime, agent, provider } = fixture(calls, tools, { default: "fail_fast" }, 2, trace);
    try {
      const output = await runtime.run(agent, { input: "read then ship" });
      expect([...executed].sort()).toEqual(["failing_read", "slow_read"]);
      expect(slowFinished).toBe(true);
      expect(provider.calls).toBe(1);
      expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual([
        ["failed", false], ["slow", true], ["queued", false], ["ship", false]
      ]);
      expect(output.toolResults[1]?.content).toEqual({ settled: true });
      for (const result of output.toolResults.slice(2)) {
        expect(result.metadata).toMatchObject({ runtimeNotRun: "reliability_fail_fast", failedToolCallId: "failed" });
      }
      expect(output.messages.filter((message) => message.role === "tool").map((message) => message.toolCallId))
        .toEqual(["failed", "slow", "queued", "ship"]);
      expect(output.reliabilitySignals).toHaveLength(1);
      expect(output.reliabilitySignals?.[0]).toMatchObject({ toolCallId: "failed", error: "lookup failed" });
      expect(trace.events.filter((event) => event.kind === "tool.started").map((event) => event.data.callId).sort())
        .toEqual(["failed", "slow"]);
    } finally {
      releaseSlow.resolve();
    }
  });

  const forgivingCases: Array<{ name: string; policy?: AgentSpec["reliabilityPolicy"] }> = [
    { name: "no policy" },
    { name: "explicit forgiving", policy: { default: "forgiving" } },
    { name: "only a different tool is fail_fast", policy: { perTool: { ship_order: "fail_fast" } } },
    { name: "per-tool forgiving overrides fail_fast default", policy: { default: "fail_fast", perTool: { charge_card: "forgiving" } } }
  ];

  it.each(forgivingCases)("preserves continuation for $name", async ({ policy }) => {
    const { runtime, agent, provider, executed } = checkout(policy);
    const output = await runtime.run(agent, { input: "checkout" });
    expect(executed).toEqual(["charge_card", "ship_order"]);
    expect(output.toolResults.map((result) => result.ok)).toEqual([false, true]);
    expect(output.toolResults[0]?.error).toBe("payment declined");
    expect(output.toolResults[1]?.content).toEqual({ shipped: true });
    expect(output.toolResults[1]?.metadata?.runtimeNotRun).toBeUndefined();
    expect(provider.calls).toBe(2);
    expect(output.content).toBe("Done.");
    expect(output.reliabilitySignals).toBeUndefined();
  });

  it("still ships after a successful charge under fail_fast", async () => {
    const { runtime, agent, provider, executed } = checkout({ default: "fail_fast" }, 1, false);
    const output = await runtime.run(agent, { input: "checkout" });
    expect(executed).toEqual(["charge_card", "ship_order"]);
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true]);
    expect(provider.calls).toBe(2);
    expect(output.content).toBe("Done.");
    expect(output.reliabilitySignals).toBeUndefined();
  });
});
