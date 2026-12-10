import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { piiRedactionMiddleware } from "./prebuilt-middleware.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions, RuntimePendingToolTurn } from "./runtime.js";

// Evidence class: deterministic fixtures. Scripted providers, local "probe" and "danger" tools, synthetic values.

type Scripted = ModelProvider & { readonly seen: ModelRequest[] };

function scripted(responses: readonly ModelResponse[]): Scripted {
  const seen: ModelRequest[] = [];
  return {
    id: "jump-tools",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const call = (name: string, id: string, value = "alpha"): ToolCall => ({ id, name, arguments: { value } });
const turn = (calls: ToolCall[], content = ""): ModelResponse => ({ content, toolCalls: calls });
const agent: AgentSpec = {
  id: "jump-agent",
  name: "Jump agent",
  instructions: "Help.",
  model: "jump-tools",
  tools: ["probe", "danger"],
  sandbox: { mode: "none" },
  guardrails: [{ id: "gate", description: "Blocks gated values.", severity: "block" }]
};

interface Counts {
  probe: number;
  danger: number;
  wrapped: number;
  approvals: string[];
}

function build(provider: ModelProvider, middleware: RuntimeMiddleware[], extra: Partial<OmegaRuntimeOptions> = {}) {
  const counts: Counts = { probe: 0, danger: 0, wrapped: 0, approvals: [] };
  const trace = new InMemoryTraceSink();
  const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } as const;
  const probe = defineTool({
    name: "probe",
    description: "Probe.",
    inputSchema: schema,
    async execute() { counts.probe += 1; return { status: "ok" }; }
  });
  const danger = defineTool({
    name: "danger",
    description: "Danger.",
    inputSchema: schema,
    annotations: { risk: "high", destructive: true, approval: { mode: "on-risk" } },
    async execute() { counts.danger += 1; return { status: "ok" }; }
  });
  const counter: RuntimeMiddleware = { name: "counter", wrapToolCall: async (_call, next) => { counts.wrapped += 1; return next(); } };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(probe).register(danger),
    trace,
    middleware: [counter, ...middleware],
    approveTool: (request: { name?: string; toolName?: string }) => {
      counts.approvals.push(String(request.name ?? request.toolName));
      return { approved: false, reason: "not today" };
    },
    guardrailChecks: [{ id: "gate", stages: ["tool_call"], check: (input: { text: string }) => (input.text.includes("gate") ? { action: "block", reason: "gated" } : { action: "pass" }) }],
    ...extra
  } as OmegaRuntimeOptions);
  return { runtime, counts, trace };
}

async function settle<T>(promise: Promise<T>): Promise<{ v?: T; e?: Error & { code?: string } }> {
  return promise.then((v) => ({ v }), (e) => ({ e }));
}

const hasCalls = (response: ModelResponse): boolean => (response.toolCalls?.length ?? 0) > 0;
const tooler = (when: (response: ModelResponse) => boolean = hasCalls, name = "tooler"): RuntimeMiddleware => ({
  name,
  afterModel: (response) => (when(response) ? { jumpTo: "tools" } : undefined)
});
const modeler: RuntimeMiddleware = { name: "modeler", afterModel: (response) => (hasCalls(response) ? { jumpTo: "model" } : undefined) };
const kinds = (trace: InMemoryTraceSink, kind: string) => trace.events.filter((event) => event.kind === kind);
const text = (value: unknown): string => JSON.stringify(value);

function mask(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(mask);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, /(^id$|Id$|At$|time|duration|elapsed|ms$|fingerprint)/i.test(key) ? "<masked>" : mask(item)])
    );
  }
  return value;
}

describe("afterModel jumpTo tools", () => {
  describe("equivalence with a hook that returns nothing", () => {
    const responses = (): ModelResponse[] => [
      turn([call("probe", "c1"), call("danger", "c2"), call("probe", "c3", "gate")], "working"),
      { content: "done" }
    ];
    const arm = async (jump: boolean) => {
      const provider = scripted(responses());
      const mw: RuntimeMiddleware = { name: "mw", afterModel: (response) => (jump && hasCalls(response) ? { jumpTo: "tools" } : undefined) };
      const { runtime, counts, trace } = build(provider, [mw]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      return { s, counts, trace, provider };
    };

    it("gives equal results, approvals, guardrail outcomes, counts, transcript and trace apart from one jump event", async () => {
      const a = await arm(true);
      const b = await arm(false);
      expect(a.s.e).toBeUndefined();
      expect(b.s.e).toBeUndefined();
      expect(a.s.v?.content).toBe(b.s.v?.content);
      expect(a.s.v?.stopReason).toBe(b.s.v?.stopReason);
      expect(text(mask(a.s.v?.toolResults))).toBe(text(mask(b.s.v?.toolResults)));
      expect(text(mask(a.s.v?.guardrails))).toBe(text(mask(b.s.v?.guardrails)));
      expect(text(mask(a.s.v?.messages))).toBe(text(mask(b.s.v?.messages)));
      expect(a.counts).toEqual(b.counts);
      expect(a.counts.probe).toBe(1);
      expect(a.counts.danger).toBe(0);
      expect(a.counts.approvals).toEqual(["danger"]);
      expect(a.provider.seen).toHaveLength(b.provider.seen.length);
      const project = (trace: InMemoryTraceSink) => trace.events.filter((event) => event.kind !== "run.middleware_jump").map((event) => ({ kind: event.kind, data: mask(event.data) }));
      expect(text(project(a.trace))).toBe(text(project(b.trace)));
      const responded = kinds(a.trace, "model.responded");
      expect(responded.length).toBeGreaterThan(0);
      expect(responded.every((event) => event.data["editedBy"] === undefined)).toBe(true);
      const jumps = kinds(a.trace, "run.middleware_jump");
      expect(jumps).toHaveLength(1);
      expect(jumps[0]?.data).toEqual({ turn: 0, hook: "afterModel", jumpTo: "tools" });
      expect(kinds(b.trace, "run.middleware_jump")).toHaveLength(0);
    });
  });

  describe("hooks after a jump", () => {
    it("runs a recorder listed before the jumper", async () => {
      const seen: string[] = [];
      const recorder: RuntimeMiddleware = { name: "recorder", afterModel: (response) => { seen.push(response.content as string); return undefined; } };
      const provider = scripted([turn([call("probe", "c1")], "first"), { content: "second" }]);
      const { runtime, counts } = build(provider, [recorder, tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(seen).toEqual(["first", "second"]);
      expect(counts.probe).toBe(1);
    });

    it("applies the directive to the response a call filter listed before the jumper left", async () => {
      const callFilter: RuntimeMiddleware = {
        name: "callFilter",
        afterModel: (response) => ({ ...response, toolCalls: (response.toolCalls ?? []).filter((item) => item.name !== "danger") })
      };
      const provider = scripted([turn([call("probe", "c1"), call("danger", "c2")]), { content: "done" }]);
      const { runtime, counts, trace } = build(provider, [callFilter, tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.danger).toBe(0);
      expect(counts.approvals).toEqual([]);
      expect(counts.probe).toBe(1);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(1);
    });

    it("settles as a response without calls when the filter leaves none", async () => {
      const callFilter: RuntimeMiddleware = { name: "callFilter", afterModel: (response) => ({ ...response, toolCalls: [] }) };
      const provider = scripted([{ content: "plain", toolCalls: [call("danger", "c1")] }, { content: "unused" }]);
      const { runtime, counts, trace } = build(provider, [callFilter, tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.danger).toBe(0);
      expect(provider.seen).toHaveLength(1);
      expect(s.v?.content).toBe("plain");
      expect(s.v?.toolResults ?? []).toHaveLength(0);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(1);
    });

    it("runs a redaction hook listed before the jumper: no address in the assistant turn", async () => {
      const provider = scripted([turn([call("probe", "c1")], "mail jo@example.com"), { content: "done" }]);
      const { runtime, counts } = build(provider, [piiRedactionMiddleware({ applyTo: ["output"] }), tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.probe).toBe(1);
      expect(provider.seen).toHaveLength(2);
      expect(text(provider.seen[1]!.messages)).not.toContain("jo@example.com");
      expect(text(s.v?.messages)).not.toContain("jo@example.com");
    });
  });

  describe("precedence", () => {
    it("[tooler, modeler] sends the run back to the model and runs no call", async () => {
      const provider = scripted([turn([call("probe", "c1")]), { content: "done" }]);
      const { runtime, counts } = build(provider, [tooler(), modeler]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.probe).toBe(0);
      expect(provider.seen).toHaveLength(2);
      expect(s.v?.content).toBe("done");
    });

    it("[modeler, tooler] sends the run back to the model and runs no call", async () => {
      const provider = scripted([turn([call("probe", "c1")]), { content: "done" }]);
      const { runtime, counts } = build(provider, [modeler, tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.probe).toBe(0);
      expect(provider.seen).toHaveLength(2);
      expect(s.v?.content).toBe("done");
    });
  });

  it("settles a handoff-only response with a tools jump as it settles without the jump", async () => {
    const response: ModelResponse = { content: "passing on", handoff: { toAgentId: "worker", reason: "Needs a specialist." } };
    const arm = async (jump: boolean) => {
      const provider = scripted([response, { content: "done" }]);
      const { runtime, counts, trace } = build(provider, [{ name: "mw", afterModel: () => (jump ? { jumpTo: "tools" } : undefined) }]);
      const s = await settle(runtime.run({ ...agent, handoffs: ["worker"] }, { input: "hi" }));
      return { s, counts, trace, requests: provider.seen.length };
    };
    const a = await arm(true);
    const b = await arm(false);
    expect(a.s.e?.message).toBe(b.s.e?.message);
    expect(a.s.e?.code).toBe(b.s.e?.code);
    expect(text(mask(a.s.v?.handoff))).toBe(text(mask(b.s.v?.handoff)));
    expect(a.s.v?.content).toBe(b.s.v?.content);
    expect(a.requests).toBe(b.requests);
    expect(a.counts).toEqual(b.counts);
    expect(kinds(a.trace, "run.middleware_jump")).toHaveLength(1);
  });

  describe("gates on a jumped call", () => {
    it("records a call the approval rejects as not run", async () => {
      const provider = scripted([turn([call("danger", "c1")]), { content: "done" }]);
      const { runtime, counts } = build(provider, [tooler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(counts.approvals).toEqual(["danger"]);
      expect(counts.danger).toBe(0);
      expect(s.v?.toolResults?.[0]?.ok).toBe(false);
      expect(s.v?.content).toBe("done");
    });

    it("ends with OMEGA_TOOL_CALL_LIMIT over toolCallLimits and does not reach wrapToolCall", async () => {
      const provider = scripted([turn([call("probe", "c1")]), { content: "done" }]);
      const { runtime, counts } = build(provider, [tooler()], { toolCallLimits: { probe: 0 } });
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.v).toBeUndefined();
      expect(s.e?.code).toBe("OMEGA_TOOL_CALL_LIMIT");
      expect(counts.wrapped).toBe(0);
      expect(counts.probe).toBe(0);
    });
  });

  it("finishes at maxModelCalls 1 with the limit marker and no jump event", async () => {
    const provider = scripted([{ content: "partial", toolCalls: [call("probe", "c1")] }, { content: "unused" }]);
    const { runtime, counts, trace } = build(provider, [tooler()], { maxModelCalls: 1, onModelCallLimit: "finish" });
    const s = await settle(runtime.run(agent, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(provider.seen).toHaveLength(1);
    expect(s.v?.stopReason).toBe("model_call_limit");
    expect(s.v?.content).toBe("partial");
    expect(s.v?.toolResults?.[0]?.metadata).toMatchObject({ runtimeNotRun: "model_call_limit" });
    expect(counts.probe).toBe(0);
    expect(kinds(trace, "run.model_call_limit")).toHaveLength(1);
    expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
  });

  it("does not apply on a finalization turn: the denial settles without a jump", async () => {
    const provider = scripted([turn([call("probe", "a")]), { content: "fin", toolCalls: [call("probe", "b")] }, { content: "done" }]);
    const { runtime, counts, trace } = build(provider, [tooler((response) => response.content === "fin")], { maxTurns: 1 });
    const s = await settle(runtime.run(agent, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(s.v?.content).toBe("done");
    expect(counts.probe).toBe(1);
    expect((s.v?.toolResults ?? []).some((result) => result.metadata?.["runtimeFinalizationToolCallDenied"] === true)).toBe(true);
    expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
  });

  it("runs under dualProcess and sends the calls through the tool path", async () => {
    const responses = [turn([call("probe", "c1")]), { content: "done" }];
    let calls = 0;
    const fast = () => responses[Math.min(calls++, responses.length - 1)]!;
    const dualProcess = { fast, slow: fast, deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const }) };
    const { runtime, counts, trace } = build(scripted([{ content: "unused" }]), [tooler()], { dualProcess });
    const s = await settle(runtime.run(agent, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(calls).toBe(2);
    expect(counts.probe).toBe(1);
    expect(s.v?.content).toBe("done");
    expect(kinds(trace, "run.middleware_jump").map((event) => event.data)).toEqual([{ turn: 0, hook: "afterModel", jumpTo: "tools" }]);
  });

  describe("result messages", () => {
    const run = async (jumpTo: unknown, extra: JsonObject = {}, hook: "afterModel" | "beforeModel" = "afterModel") => {
      const mw: RuntimeMiddleware = { name: "bad", [hook]: () => ({ jumpTo, ...extra }) } as RuntimeMiddleware;
      const { runtime } = build(scripted([{ content: "x" }]), [mw]);
      return settle(runtime.run(agent, { input: "hi" }));
    };

    it("names the one-field rule for a tools jump with another field", async () => {
      const s = await run("tools", { output: "x" });
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': afterModel must return a jumpTo \"model\" or \"tools\" with no other field, or nothing to leave it unchanged.");
    });

    it("names the accepted targets for an unknown afterModel jump", async () => {
      const s = await run("other");
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': afterModel must return jumpTo \"end\", \"model\" or \"tools\", or nothing to leave it unchanged.");
    });

    it("control: beforeModel refuses a tools jump with the unchanged message", async () => {
      const s = await run("tools", {}, "beforeModel");
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': beforeModel must return jumpTo \"end\", or nothing to leave it unchanged.");
    });
  });

  it("control: a resumed pendingToolTurn runs its calls and reads no afterModel directive", async () => {
    const pendingToolTurn: RuntimePendingToolTurn = {
      index: 0,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [call("probe", "c1")] }
      ]
    };
    const provider = scripted([{ content: "done" }]);
    const { runtime, counts, trace } = build(provider, [tooler()]);
    const s = await settle(runtime.run(agent, { input: "hi" }, { pendingToolTurn } as OmegaRuntimeRunOptions));
    expect(s.e).toBeUndefined();
    expect(s.v?.content).toBe("done");
    expect(counts.probe).toBe(1);
    expect(provider.seen).toHaveLength(1);
    expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
  });
});
