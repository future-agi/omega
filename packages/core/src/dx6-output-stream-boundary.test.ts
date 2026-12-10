// NOT_RUN by the writer. Output-boundary regressions adapted from DX6-SOL-01 / DX6-SOL-1 / DX6-SOL-03.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import type { GuardrailCheck, GuardrailVerdict } from "./guardrails.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "./types.js";

const marker = "DX6_UNCHECKED_OUTPUT_MARKER";
const accepted = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const;
const agent: AgentSpec = { id: "fixture", name: "fixture", model: "scripted", instructions: "fixture", tools: [], sandbox: { mode: "none" } };
const guarded: AgentSpec = { ...agent, guardrails: [{ id: "output-check", description: "fixture", severity: "block" }] };
const response: ModelResponse = { content: marker };
function barrier() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}
function scripted(answer = response) {
  let calls = 0;
  const provider: ModelProvider = {
    id: "scripted", supports: ["text", "file"],
    async generate() { calls++; return answer; },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      calls++;
      yield { kind: "model.stream.started" };
      yield { kind: "model.stream.raw", raw: { draft: answer.content } };
      yield { kind: "model.stream.reasoning", content: "draft reasoning" };
      yield { kind: "model.stream.delta", content: answer.content };
      yield { kind: "model.stream.completed", response: answer };
    },
  };
  return { provider, calls: () => calls };
}

describe("DX6 terminal publication after all output checks", () => {
  for (const withVerifier of [false, true]) {
    it.each(["block", "redact", "throw", "cancel", "pass"] as const)(`holds %s output (verifier=${withVerifier}) until settled`, async (action) => {
      const events: ModelStreamEvent[] = [];
      const gate = barrier();
      let checks = 0, verifies = 0;
      const abort = new AbortController();
      const check: GuardrailCheck = { id: "output-check", stages: ["output"], async check({ stage, text }): Promise<GuardrailVerdict> {
        expect(stage).toBe("output");
        expect(text).toBe(marker);
        checks++;
        await gate.pending;
        if (action === "throw") throw new Error("OUTPUT_CHECK_FAILED");
        if (action === "cancel") abort.abort(new Error("OUTPUT_CHECK_CANCELED"));
        if (action === "block") return { action: "block", reason: "fixture", message: "SAFE_REFUSAL" };
        if (action === "redact") return { action: "redact", text: "SAFE_REDACTION" };
        return { action: "pass" };
      } };
      const model = scripted();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider), tools: new ToolRegistry(), guardrailChecks: [check],
        ...(withVerifier ? { adversarialVerify: { verifier: { async verify() { verifies++; return accepted; } }, maxRetries: 0, exhaustion: "fail_closed" as const } } : {}) });
      // Observe rejection immediately: an old candidate must fail assertions, not create an unhandled rejection.
      const running = runtime.run(guarded, { input: "fixture" }, { signal: abort.signal, onModelStreamEvent: (event) => { events.push(event); } })
        .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
      let pendingEvents: ModelStreamEvent[] = [];
      try {
        await vi.waitFor(() => expect(checks).toBe(1));
        expect(model.calls()).toBe(1);
        expect(verifies).toBe(withVerifier ? 1 : 0);
        pendingEvents = [...events]; // includes raw/reasoning/completed, not only text deltas
      } finally { gate.release(); }
      const settled = await running;
      expect(pendingEvents).toEqual([]);
      if (action === "throw" || action === "cancel") {
        expect(settled.error).toBeInstanceOf(Error);
        expect(String(settled.error)).toContain(action === "throw" ? "OUTPUT_CHECK_FAILED" : "OUTPUT_CHECK_CANCELED");
        expect(settled.value).toBeUndefined();
        expect(events).toEqual([]);
      } else {
        expect(settled.error).toBeUndefined();
        const expected = action === "block" ? "SAFE_REFUSAL" : action === "redact" ? "SAFE_REDACTION" : marker;
        expect(settled.value!.content).toBe(expected);
        expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual([expected]);
        expect(events.filter((event) => event.kind === "model.stream.completed").map((event) => event.response?.content)).toEqual([expected]);
        if (action !== "pass") expect(JSON.stringify(settled.value!.messages)).not.toContain(marker);
      }
      if (action !== "pass") expect(JSON.stringify(events)).not.toContain(marker);
    });
  }

  it("keeps ungated and input-only streams live while the provider is still producing", async () => {
    for (const inputOnly of [false, true]) {
      const gate = barrier();
      const events: ModelStreamEvent[] = [];
      let reached = false;
      const model = scripted();
      const original = model.provider.stream!;
      model.provider.stream = async function* (request) {
        yield { kind: "model.stream.delta", content: "LIVE_PREFIX" };
        reached = true;
        await gate.pending;
        yield* original(request);
      };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider),
        ...(inputOnly ? { guardrailChecks: [{ id: "output-check", stages: ["input"] as const, check: () => ({ action: "pass" as const }) }] } : {}) });
      const running = runtime.run(inputOnly ? { ...guarded, guardrails: [{ ...guarded.guardrails![0]!, builtin: "pattern", pattern: marker }] } : agent, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
      try {
        await vi.waitFor(() => expect(reached).toBe(true));
        expect(events.some((event) => event.kind === "model.stream.delta" && event.content === "LIVE_PREFIX")).toBe(true);
      } finally { gate.release(); }
      await running;
      expect(events.some((event) => event.kind === "model.stream.raw")).toBe(true);
    }
  });

  it("holds built-in output checks as well as attached checks", async () => {
    const events: ModelStreamEvent[] = [];
    const model = scripted();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider) });
    const result = await runtime.run({ ...agent, guardrails: [{ id: "builtin", description: "fixture", severity: "block", builtin: "pattern", pattern: marker }] },
      { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(model.calls()).toBe(1);
    expect(JSON.stringify(events)).not.toContain(marker);
    expect(events.filter((event) => event.kind === "model.stream.completed").map((event) => event.response?.content)).toEqual([result.content]);
  });

  it("releases intermediate calls but not their preamble before the output boundary", async () => {
    const events: ModelStreamEvent[] = [];
    let turns = 0, toolCalls = 0;
    const model = scripted();
    model.provider.stream = async function* () {
      const answer: ModelResponse = ++turns === 1
        ? { content: marker, toolCalls: [{ id: "call-1", name: "fixture_tool", arguments: {} }] }
        : response;
      yield { kind: "model.stream.delta", content: answer.content };
      yield { kind: "model.stream.completed", response: answer };
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider),
      tools: new ToolRegistry().register({ name: "fixture_tool", description: "fixture", inputSchema: { type: "object", properties: {} }, async execute() { toolCalls++; return "ok"; } }),
      guardrailChecks: [{ id: "output-check", stages: ["output"], check() {
        expect(toolCalls).toBe(1);
        expect(JSON.stringify(events)).not.toContain(marker);
        expect(events.filter((event) => event.kind === "model.stream.tool_call")).toHaveLength(1);
        return { action: "redact", text: "SAFE_FINAL" };
      } }] });
    const result = await runtime.run({ ...guarded, tools: ["fixture_tool"] }, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(result.content).toBe("SAFE_FINAL");
    expect(JSON.stringify(events)).not.toContain(marker);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["SAFE_FINAL"]);
  });
});

describe("FW29 tool-call presentation excludes provider replay payloads", () => {
  for (const nativeStream of [true, false]) {
    it.each(["refuted", "redacted"] as const)(`keeps replay metadata private when %s (nativeStream=${nativeStream})`, async (outcome) => {
      const reasoningMarker = "FW29_PRIVATE_TOOL_REASONING";
      const opaqueMarker = "FW29_OPAQUE_REPLAY_PAYLOAD";
      const calls: (ToolCall & { replayPayload: { text: string } })[] = [
        { id: "call-1", name: "fixture_tool", arguments: { query: "status" },
          providerMetadata: { chatCompletions: { reasoningContent: reasoningMarker } },
          replayPayload: { text: opaqueMarker } },
        { id: "call-2", name: "fixture_tool", arguments: { query: "health" },
          providerMetadata: { anthropic: { thinking: [{ type: "thinking", thinking: reasoningMarker, signature: "fixture-signature" }] } },
          replayPayload: { text: opaqueMarker } },
      ];
      const originalCalls = structuredClone(calls);
      const presentation = calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: structuredClone(args) }));
      const events: ModelStreamEvent[] = [];
      const gate = barrier();
      let turns = 0, executions = 0, checks = 0;
      let replayedCalls: ModelResponse["toolCalls"];
      const next = (request: ModelRequest): ModelResponse => {
        if (++turns === 1) return { content: "", toolCalls: calls };
        replayedCalls = structuredClone(request.messages.find((message) => message.role === "assistant" && message.toolCalls?.length)?.toolCalls);
        return { content: "UNCHECKED_TERMINAL_ANSWER" };
      };
      const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) { return next(request); } };
      if (nativeStream) provider.stream = async function* (request) {
        const answer = next(request);
        // No raw/reasoning events: the marker exists only inside the calls.
        for (const toolCall of answer.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response: answer };
      };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register({ name: "fixture_tool", description: "fixture", inputSchema: { type: "object", properties: { query: { type: "string" } } },
          async execute() { executions++; return "ok"; } }),
        ...(outcome === "refuted"
          ? { adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed" as const, verifier: { async verify() {
              checks++; await gate.pending;
              return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong" as const, accept: false, refutation: "METADATA_FIXTURE_REJECTED" };
            } } } }
          : { guardrailChecks: [{ id: "output-check", stages: ["output"] as const, async check(): Promise<GuardrailVerdict> {
              checks++; await gate.pending;
              return { action: "redact", text: "SAFE_FINAL" };
            } }] }),
      });
      const running = runtime.run({ ...(outcome === "redacted" ? guarded : agent), tools: ["fixture_tool"] }, { input: "fixture" },
        { onModelStreamEvent: (event) => { events.push(event); } })
        .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
      let pendingEvents: ModelStreamEvent[] = [];
      try {
        await vi.waitFor(() => expect(checks).toBe(1));
        pendingEvents = structuredClone(events);
      } finally { gate.release(); }
      const settled = await running;
      // Assertion-based reds on RC1 and round 1: safe arguments cannot explain either marker.
      expect(JSON.stringify(pendingEvents)).not.toContain(reasoningMarker);
      expect(JSON.stringify(pendingEvents)).not.toContain(opaqueMarker);
      expect(JSON.stringify(events)).not.toContain(reasoningMarker);
      expect(JSON.stringify(events)).not.toContain(opaqueMarker);
      expect(JSON.stringify(events)).not.toContain("UNCHECKED_TERMINAL_ANSWER");
      expect(pendingEvents.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toStrictEqual(presentation);
      expect(pendingEvents.filter((event) => event.kind === "model.stream.completed").map((event) => event.response?.toolCalls)).toStrictEqual([presentation]);
      expect(JSON.stringify(replayedCalls)).toBe(JSON.stringify(originalCalls));
      expect(calls).toStrictEqual(originalCalls);
      expect(turns).toBe(2);
      expect(executions).toBe(2);
      if (outcome === "refuted") {
        expect(settled.error).toBeInstanceOf(Error);
        expect(String(settled.error)).toContain("METADATA_FIXTURE_REJECTED");
        expect(settled.value).toBeUndefined();
      } else {
        expect(settled.error).toBeUndefined();
        expect(settled.value!.content).toBe("SAFE_FINAL");
        expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["SAFE_FINAL"]);
        expect(settled.value!.messages.find((message) => message.role === "assistant" && message.toolCalls?.length)?.toolCalls).toStrictEqual(originalCalls);
      }
    });
  }

  it("leaves ungated tool-call event payloads unchanged", async () => {
    const call = { id: "call-1", name: "fixture_tool", arguments: {}, providerMetadata: { chatCompletions: { reasoningContent: "UNGATED_REPLAY" } } };
    const events: ModelStreamEvent[] = [];
    let turns = 0;
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { throw new Error("stream required"); },
      async *stream() {
        if (++turns === 1) {
          yield { kind: "model.stream.tool_call", toolCall: call };
          yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
        } else yield { kind: "model.stream.completed", response: { content: "done" } };
      } };
    await new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register({ name: "fixture_tool", description: "fixture", inputSchema: { type: "object", properties: {} }, async execute() { return "ok"; } }) })
      .run({ ...agent, tools: ["fixture_tool"] }, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(events.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toStrictEqual([call]);
    expect(events.find((event) => event.kind === "model.stream.completed")?.response?.toolCalls).toStrictEqual([call]);
    expect(turns).toBe(2);
  });
});

describe("DX6 presentation does not impose a new content-size contract", () => {
  it("returns equivalent verified binary content with or without a stream sink", async () => {
    const content: ModelResponse["content"] = [
      { type: "text", text: "binary answer" },
      { type: "file", mimeType: "application/octet-stream", filename: "fixture.bin", data: Buffer.alloc(1_048_576, 42).toString("base64") },
    ];
    expect(JSON.stringify(content).length).toBeGreaterThan(1_048_576);
    const bare = scripted({ content });
    const withoutSink = await new OmegaRuntime({ providers: new ProviderRegistry().register(bare.provider),
      adversarialVerify: { verifier: { async verify() { return accepted; } }, maxRetries: 0 } }).run(agent, { input: "fixture" });
    const events: ModelStreamEvent[] = [];
    const gate = barrier();
    let verifying = false;
    const model = scripted({ content });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider),
      adversarialVerify: { verifier: { async verify() { verifying = true; await gate.pending; return accepted; } }, maxRetries: 0 } });
    const running = runtime.run(agent, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } })
      .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
    try {
      await vi.waitFor(() => expect(verifying).toBe(true));
      expect(events).toEqual([]);
    } finally { gate.release(); }
    const settled = await running;
    expect(settled.error).toBeUndefined();
    expect(settled.value!.content).toEqual(withoutSink.content);
    expect(settled.value!.content).toEqual(content);
    expect(bare.calls()).toBe(1);
    expect(model.calls()).toBe(1);
    expect(events.filter((event) => event.kind === "model.stream.completed").map((event) => event.response?.content)).toEqual([content]);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual([content]);
  });
});

describe("FW29 output-check selection and generated responses", () => {
  it.each(["omitted", "inherited-output"] as const)("holds output when stages are %s", async (stages) => {
    const events: ModelStreamEvent[] = [];
    let beforeOutput: ModelStreamEvent[] = [];
    const check: GuardrailCheck = Object.assign(Object.create(stages === "inherited-output" ? { stages: ["output"] } : null), {
      id: "output-check",
      check({ stage }: { stage: string }): GuardrailVerdict {
        if (stage === "input") return { action: "pass" };
        beforeOutput = [...events];
        return { action: "redact", text: "SAFE_DEFAULT_STAGES" };
      },
    });
    const model = scripted();
    const result = await new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider), guardrailChecks: [check] })
      .run(guarded, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(beforeOutput).toEqual([]);
    expect(result.content).toBe("SAFE_DEFAULT_STAGES");
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it("holds synthetic generate-only streams until their output is redacted", async () => {
    const events: ModelStreamEvent[] = [];
    let beforeOutput: ModelStreamEvent[] = [];
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { return response; } };
    const result = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
      guardrailChecks: [{ id: "output-check", stages: ["output"], check() {
        beforeOutput = [...events];
        return { action: "redact", text: "SAFE_GENERATED" };
      } }] }).run(guarded, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(beforeOutput).toEqual([]);
    expect(result.content).toBe("SAFE_GENERATED");
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["SAFE_GENERATED"]);
    expect(events.filter((event) => event.kind === "model.stream.completed").map((event) => event.response?.content)).toEqual(["SAFE_GENERATED"]);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it("withholds a warn-severity check that can still redact output", async () => {
    const events: ModelStreamEvent[] = [];
    const model = scripted();
    const result = await new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider),
      guardrailChecks: [{ id: "output-check", stages: ["output"], check: () => ({ action: "redact", text: "SAFE_WARN" }) }] })
      .run({ ...agent, guardrails: [{ ...guarded.guardrails![0]!, severity: "warn" }] }, { input: "fixture" },
        { onModelStreamEvent: (event) => { events.push(event); } });
    expect(result.content).toBe("SAFE_WARN");
    expect(JSON.stringify(events)).not.toContain(marker);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["SAFE_WARN"]);
  });
});
