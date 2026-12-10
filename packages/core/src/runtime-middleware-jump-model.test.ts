import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { piiRedactionMiddleware } from "./prebuilt-middleware.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "./adversarial-verify.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type {
  AgentSpec,
  JsonObject,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolCall,
  ToolResult
} from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions, RuntimePendingToolTurn } from "./runtime.js";

// Evidence class: deterministic fixtures. Scripted providers, a local "probe" tool, synthetic values.

const NUDGE = "Reply again: give your answer or call a tool.";
const NOT_RUN = "not run: middleware asked the model again (middleware_model)";

type Scripted = ModelProvider & { readonly seen: ModelRequest[] };

function scripted(responses: readonly ModelResponse[], native = false): Scripted {
  const seen: ModelRequest[] = [];
  const next = (request: ModelRequest): ModelResponse => {
    seen.push(request);
    return responses[Math.min(seen.length - 1, responses.length - 1)]!;
  };
  const provider: ModelProvider & { seen: ModelRequest[]; stream?: ModelProvider["stream"] } = {
    id: "jump-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      return next(request);
    }
  };
  if (native) {
    provider.stream = async function* (request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
      const response = next(request);
      yield { kind: "model.stream.delta", content: response.content } as ModelStreamEvent;
      yield { kind: "model.stream.completed", response } as ModelStreamEvent;
    };
  }
  return provider;
}

const probeCall = (id = "p1"): ToolCall => ({ id, name: "probe", arguments: { value: "alpha" } });
const probeTurn = (id = "p1", content = ""): ModelResponse => ({ content, toolCalls: [probeCall(id)] });
const agent: AgentSpec = {
  id: "jump-agent",
  name: "Jump agent",
  instructions: "Help.",
  model: "jump-model",
  tools: ["probe"],
  sandbox: { mode: "none" }
};

function build(provider: ModelProvider, middleware: RuntimeMiddleware[], extra: Partial<OmegaRuntimeOptions> = {}) {
  const executed: JsonObject[] = [];
  const trace = new InMemoryTraceSink();
  const tool = defineTool({
    name: "probe",
    description: "Probe.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    async execute(input: JsonObject) {
      executed.push({ value: String(input["value"]) });
      return { status: "ok" };
    }
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(tool),
    trace,
    middleware,
    ...extra
  });
  return { runtime, executed, trace };
}

async function settle<T>(promise: Promise<T>): Promise<{ v?: T; e?: Error & { code?: string; limit?: number; attempted?: number; turn?: number } }> {
  return promise.then((v) => ({ v }), (e) => ({ e }));
}

/** A jumper that returns the model jump for each response that `when` accepts (default: every response). */
function modeler(when: (response: ModelResponse, index: number) => boolean = () => true, name = "modeler"): RuntimeMiddleware {
  let index = -1;
  return { name, afterModel: (response) => { index += 1; return when(response, index) ? { jumpTo: "model" } : undefined; } };
}

const ender: RuntimeMiddleware = { name: "ender", afterModel: () => ({ jumpTo: "end", output: "stopped" }) };

const hasCalls = (response: ModelResponse): boolean => (response.toolCalls?.length ?? 0) > 0;
const kinds = (trace: InMemoryTraceSink, kind: string) => trace.events.filter((event) => event.kind === kind);
const text = (value: unknown): string => JSON.stringify(value);

interface Recorded {
  readonly onToolResultCalls: ToolResult[];
  readonly committed: { index: number; messages: Message[] }[];
  readonly options: OmegaRuntimeRunOptions;
}

function recording(extra: OmegaRuntimeRunOptions = {}): Recorded {
  const onToolResultCalls: ToolResult[] = [];
  const committed: { index: number; messages: Message[] }[] = [];
  return {
    onToolResultCalls,
    committed,
    options: {
      ...extra,
      onToolResult: (result: ToolResult) => { onToolResultCalls.push(result); },
      onTurnCommitted: (turn: { index: number; messages: Message[] }) => { committed.push({ index: turn.index, messages: [...turn.messages] }); }
    } as OmegaRuntimeRunOptions
  };
}

describe("afterModel jumpTo model", () => {
  it("calls the model again, records the calls as not run, and keeps the assistant turn", async () => {
    const provider = scripted([probeTurn(), { content: "done" }]);
    const { runtime, executed, trace } = build(provider, [modeler(hasCalls)]);
    const rec = recording();
    const s = await settle(runtime.run(agent, { input: "hi" }, rec.options));
    expect(s.e).toBeUndefined();
    expect(provider.seen).toHaveLength(2);
    const last = provider.seen[1]!.messages.at(-1)!;
    expect(last.role).toBe("tool");
    expect(text(last)).toContain(NOT_RUN);
    expect(executed).toHaveLength(0);
    expect(s.v?.content).toBe("done");
    expect(s.v?.stopReason).toBeUndefined();
    expect(s.v?.toolResults?.[0]?.metadata).toMatchObject({ runtimeNotRun: "middleware_model" });
    expect(s.v?.toolResults?.[0]?.error).toBe(NOT_RUN);
    expect(kinds(trace, "tool.finished")[0]?.data).toMatchObject({ name: "probe", ok: false, runtimeNotRun: "middleware_model" });
    const jumps = kinds(trace, "run.middleware_jump");
    expect(jumps).toHaveLength(1);
    expect(jumps[0]?.data).toEqual({ turn: 0, hook: "afterModel", jumpTo: "model" });
    expect(rec.onToolResultCalls).toHaveLength(1);
    expect(rec.committed[0]?.index).toBe(0);
    expect(text(rec.committed[0]?.messages)).toContain(NOT_RUN);
  });

  it("asks again after a response with no calls, ending the request with one transient nudge", async () => {
    const provider = scripted([{ content: "draft" }, { content: "done" }]);
    const { runtime } = build(provider, [modeler((response) => response.content === "draft")]);
    const rec = recording();
    const s = await settle(runtime.run(agent, { input: "hi" }, rec.options));
    expect(s.e).toBeUndefined();
    expect(provider.seen).toHaveLength(2);
    const tail = provider.seen[1]!.messages.slice(-2);
    expect(tail[0]).toMatchObject({ role: "assistant", content: "draft" });
    expect(tail[1]).toMatchObject({ role: "user", content: NUDGE });
    expect(s.v?.content).toBe("done");
    expect(text(s.v?.messages)).not.toContain(NUDGE);
    expect(text(rec.committed)).not.toContain(NUDGE);
  });

  it("does not count the jumped calls against maxToolCalls or toolCallLimits", async () => {
    const provider = scripted([probeTurn("a"), probeTurn("b"), probeTurn("c"), { content: "done" }]);
    const { runtime, executed } = build(provider, [modeler((_response, index) => index < 2)], { toolCallLimits: { probe: 1 } });
    const s = await settle(runtime.run(agent, { input: "hi" }, { maxToolCalls: 1 }));
    expect(s.e).toBeUndefined();
    expect(provider.seen).toHaveLength(4);
    expect(executed).toHaveLength(1);
    expect(s.v?.content).toBe("done");
    expect((s.v?.toolResults ?? []).filter((result) => /limit/i.test(result.error ?? ""))).toHaveLength(0);
  });

  describe("maxModelCalls: 1 with a jump on every response", () => {
    it("throws OMEGA_MODEL_CALL_LIMIT before the second request", async () => {
      const provider = scripted([probeTurn(), probeTurn("p2")]);
      const { runtime, executed } = build(provider, [modeler()], { maxModelCalls: 1 });
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.v).toBeUndefined();
      expect(s.e?.code).toBe("OMEGA_MODEL_CALL_LIMIT");
      expect(s.e?.limit).toBe(1);
      expect(s.e?.attempted).toBe(2);
      expect(provider.seen).toHaveLength(1);
      expect(executed).toHaveLength(0);
    });

    it("finishes at the limit with the limit marker and no jump event", async () => {
      const provider = scripted([{ content: "partial", toolCalls: [probeCall()] }, { content: "unused" }]);
      const { runtime, executed, trace } = build(provider, [modeler()], { maxModelCalls: 1, onModelCallLimit: "finish" });
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(provider.seen).toHaveLength(1);
      expect(s.v?.stopReason).toBe("model_call_limit");
      expect(s.v?.content).toBe("partial");
      expect(s.v?.toolResults?.[0]?.metadata).toMatchObject({ runtimeNotRun: "model_call_limit" });
      expect(kinds(trace, "run.model_call_limit")).toHaveLength(1);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
      expect(executed).toHaveLength(0);
    });
  });

  describe("maxTurns: 3 with a jump on every response", () => {
    it("finalizes with a tool-free fourth request and records jumps for turns 0 to 2 only", async () => {
      const provider = scripted([probeTurn("a"), probeTurn("b"), probeTurn("c"), { content: "final" }]);
      const { runtime, executed, trace } = build(provider, [modeler()], { maxTurns: 3 });
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(provider.seen).toHaveLength(4);
      const fourth = provider.seen[3]!;
      expect(fourth.toolChoice === "none" || fourth.tools.length === 0).toBe(true);
      expect(s.v?.stopReason).toBe("turn_limit");
      expect(s.v?.content).toBe("final");
      expect((s.v?.toolResults ?? []).filter((result) => result.metadata?.["runtimeNotRun"] === "middleware_model")).toHaveLength(3);
      expect(executed).toHaveLength(0);
      expect(kinds(trace, "run.middleware_jump").map((event) => event.data["turn"])).toEqual([0, 1, 2]);
    });

    it("throws OMEGA_TURN_LIMIT when the policy is error", async () => {
      const provider = scripted([probeTurn("a"), probeTurn("b"), probeTurn("c"), { content: "final" }]);
      const { runtime, executed } = build(provider, [modeler()], { maxTurns: 3, onTurnLimit: "error" });
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.v).toBeUndefined();
      expect(s.e?.code).toBe("OMEGA_TURN_LIMIT");
      expect(s.e?.limit).toBe(3);
      expect(s.e?.attempted).toBe(4);
      expect(s.e?.turn).toBe(3);
      expect(provider.seen).toHaveLength(3);
      expect(executed).toHaveLength(0);
    });
  });

  it("does not apply on a finalization turn: the denial settles as without a jump", async () => {
    const provider = scripted([probeTurn("a"), { content: "fin", toolCalls: [probeCall("b")] }, { content: "done" }]);
    const { runtime, executed, trace } = build(provider, [modeler((response) => response.content === "fin")], { maxTurns: 1 });
    const s = await settle(runtime.run(agent, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(s.v?.content).toBe("done");
    expect(executed).toHaveLength(1);
    expect((s.v?.toolResults ?? []).some((result) => result.metadata?.["runtimeFinalizationToolCallDenied"] === true)).toBe(true);
    expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
  });

  describe("hooks after a jump", () => {
    it("runs a redaction hook listed before the jumper, on both responses", async () => {
      const provider = scripted([
        { content: "mail jo@example.com", toolCalls: [probeCall()] },
        { content: "again jo@example.com" }
      ]);
      const pii = piiRedactionMiddleware({ applyTo: ["output"] });
      const { runtime } = build(provider, [pii, modeler(hasCalls)]);
      const rec = recording();
      const s = await settle(runtime.run(agent, { input: "hi" }, rec.options));
      expect(s.e).toBeUndefined();
      expect(provider.seen).toHaveLength(2);
      expect(text(provider.seen[1]!.messages)).not.toContain("jo@example.com");
      expect(text(rec.committed)).not.toContain("jo@example.com");
      expect(s.v?.content).not.toContain("jo@example.com");
    });

    it("runs a recorder listed before the jumper", async () => {
      const seen: string[] = [];
      const recorder: RuntimeMiddleware = { name: "recorder", afterModel: (response) => { seen.push(response.content as string); return undefined; } };
      const provider = scripted([probeTurn("p1", "first"), { content: "second" }]);
      const { runtime } = build(provider, [recorder, modeler(hasCalls)]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(seen).toEqual(["first", "second"]);
    });

    it("adds no name to editedBy for the directive", async () => {
      const provider = scripted([probeTurn(), { content: "done" }]);
      const { runtime, trace } = build(provider, [modeler(hasCalls)]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      const responded = kinds(trace, "model.responded");
      expect(responded.length).toBeGreaterThan(0);
      expect(responded.every((event) => event.data["editedBy"] === undefined)).toBe(true);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(1);
    });
  });

  describe("precedence", () => {
    it("ends when an ender is listed before a modeler", async () => {
      const provider = scripted([probeTurn(), { content: "unused" }]);
      const { runtime, executed } = build(provider, [ender, modeler()]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(s.v?.stopReason).toBe("middleware_end");
      expect(s.v?.content).toBe("stopped");
      expect(provider.seen).toHaveLength(1);
      expect(executed).toHaveLength(0);
    });

    it("control: [modeler, ender] ends because the ender runs first", async () => {
      const provider = scripted([probeTurn(), { content: "unused" }]);
      const { runtime, executed, trace } = build(provider, [modeler(), ender]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(s.v?.stopReason).toBe("middleware_end");
      expect(provider.seen).toHaveLength(1);
      expect(executed).toHaveLength(0);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
    });
  });

  it("routes no handoff from a jumped response", async () => {
    const provider = scripted([{ content: "passing on", handoff: { toAgentId: "worker", reason: "Needs a specialist." } }, { content: "done" }]);
    const { runtime, executed } = build(provider, [modeler((response) => response.handoff !== undefined)]);
    const s = await settle(runtime.run({ ...agent, handoffs: ["worker"] }, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(provider.seen).toHaveLength(2);
    expect(s.v?.handoff).toBeUndefined();
    expect(s.v?.content).toBe("done");
    expect(executed).toHaveLength(0);
  });

  it("discards the jumped draft under a verifier and answers with the second response", async () => {
    const claimed: string[] = [];
    const events: ModelStreamEvent[] = [];
    const provider = scripted([{ content: "draft" }, { content: "done" }], true);
    const { runtime } = build(provider, [modeler((response) => response.content === "draft")], {
      adversarialVerify: {
        maxRetries: 0,
        exhaustion: "fail_closed",
        verifier: {
          async verify(input: AdversarialVerifyInput) {
            claimed.push(input.claimedSolution);
            return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
          }
        }
      }
    });
    const s = await settle(runtime.run(agent, { input: "hi" }, { onModelStreamEvent: (event: ModelStreamEvent) => { events.push(structuredClone(event)); } } as OmegaRuntimeRunOptions));
    expect(s.e).toBeUndefined();
    expect(s.v?.content).toBe("done");
    expect(provider.seen).toHaveLength(2);
    expect(claimed).toEqual(["done"]);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["done"]);
    expect(events.filter((event) => event.kind === "model.stream.retracted").every((event) => event.metadata?.["reason"] === "middleware_model")).toBe(true);
  });

  it("runs under dualProcess and still runs no tool", async () => {
    const responses = [probeTurn(), { content: "done" }];
    let calls = 0;
    const fast = () => responses[Math.min(calls++, responses.length - 1)]!;
    const dualProcess = {
      fast,
      slow: fast,
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const })
    };
    const { runtime, executed, trace } = build(scripted([{ content: "unused" }]), [modeler(hasCalls)], { dualProcess });
    const s = await settle(runtime.run(agent, { input: "hi" }));
    expect(s.e).toBeUndefined();
    expect(calls).toBe(2);
    expect(executed).toHaveLength(0);
    expect(s.v?.content).toBe("done");
    expect(kinds(trace, "run.middleware_jump")).toHaveLength(1);
  });

  describe("result messages", () => {
    const run = async (jumpTo: unknown, extra: JsonObject = {}, hook: "afterModel" | "beforeModel" = "afterModel") => {
      const mw: RuntimeMiddleware = { name: "bad", [hook]: () => ({ jumpTo, ...extra }) } as RuntimeMiddleware;
      const { runtime } = build(scripted([{ content: "x" }]), [mw]);
      return settle(runtime.run(agent, { input: "hi" }));
    };

    it("names the extra field rule for a model jump with another field", async () => {
      const s = await run("model", { output: "x" });
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': afterModel must return a jumpTo \"model\" or \"tools\" with no other field, or nothing to leave it unchanged.");
    });

    it("names the accepted targets for an unknown afterModel jump", async () => {
      const s = await run("other");
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': afterModel must return jumpTo \"end\", \"model\" or \"tools\", or nothing to leave it unchanged.");
    });

    it("control: beforeModel refuses a model jump with the unchanged message", async () => {
      const s = await run("model", {}, "beforeModel");
      expect(s.v).toBeUndefined();
      expect(s.e?.message).toBe("Middleware 'bad': beforeModel must return jumpTo \"end\", or nothing to leave it unchanged.");
    });
  });

  describe("controls", () => {
    it("control: no directive leaves the run unchanged", async () => {
      const provider = scripted([probeTurn(), { content: "done" }]);
      const { runtime, executed, trace } = build(provider, [modeler(() => false)]);
      const s = await settle(runtime.run(agent, { input: "hi" }));
      expect(s.e).toBeUndefined();
      expect(s.v?.content).toBe("done");
      expect(executed).toHaveLength(1);
      expect(provider.seen).toHaveLength(2);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
    });

    it("control: a resumed pendingToolTurn runs its calls and reads no afterModel directive", async () => {
      const pendingToolTurn: RuntimePendingToolTurn = {
        index: 0,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "", toolCalls: [probeCall()] }
        ]
      };
      const provider = scripted([{ content: "done" }]);
      const { runtime, executed, trace } = build(provider, [modeler(hasCalls)]);
      const s = await settle(runtime.run(agent, { input: "hi" }, { pendingToolTurn }));
      expect(s.e).toBeUndefined();
      expect(s.v?.content).toBe("done");
      expect(executed).toHaveLength(1);
      expect(provider.seen).toHaveLength(1);
      expect(kinds(trace, "run.middleware_jump")).toHaveLength(0);
    });
  });
});
