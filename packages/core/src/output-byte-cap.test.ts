import { describe, expect, it } from "vitest";

import { createOmega, jsonObjectOutput } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import * as workflow from "./workflow.js";
import { functionModel } from "./testing/scripted-model.js";
import { capModelStreamEvents, type OutputByteCapState } from "./output-byte-cap.js";
import type { AgentSpec, ModelProvider, ModelResponse, ModelStreamEvent, RunOutput } from "./types.js";

// Synthetic providers only: every answer here is generated text, no live provider.
const LIMIT = 262_144;
const agent = (extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "answer", name: "Answer", instructions: "Answer.", model: "fixture", ...extra });

const runtimeFor = (provider: ModelProvider): OmegaRuntime => new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });

const run = (provider: ModelProvider, spec: AgentSpec = agent(), options: Record<string, unknown> = {}): Promise<RunOutput> =>
  runtimeFor(provider).run(spec, { input: "go" }, options as OmegaRuntimeRunOptions);

const answering = (content: string, extra: Partial<ModelResponse> = {}): ModelProvider =>
  functionModel({ id: "fixture", respond: () => ({ content, ...extra }) });

/** A provider that streams the given pieces as deltas, then (optionally) a tool call, then completes. */
const streaming = (pieces: readonly string[], opts: { readonly toolCallAfter?: boolean; readonly usage?: ModelResponse["usage"] } = {}): ModelProvider => ({
  id: "fixture",
  supports: ["text"],
  async generate(): Promise<ModelResponse> { return { content: pieces.join("") }; },
  async *stream(): AsyncIterable<ModelStreamEvent> {
    for (const piece of pieces) yield { kind: "model.stream.delta", content: piece };
    yield { kind: "model.stream.raw", raw: { type: "tail" } };
    if (opts.toolCallAfter === true) yield { kind: "model.stream.tool_call", toolCall: { id: "c1", name: "lookup", arguments: {} } };
    yield { kind: "model.stream.completed", response: { content: pieces.join(""), ...(opts.usage !== undefined ? { usage: opts.usage } : {}) } };
  }
});

/** Runs the cap wrapper alone over a fixed event list and returns what it forwards. */
const capped = async (events: readonly ModelStreamEvent[], limit: number): Promise<ModelStreamEvent[]> => {
  async function* source(): AsyncIterable<ModelStreamEvent> { yield* events; }
  const state: OutputByteCapState = { cut: undefined };
  const out: ModelStreamEvent[] = [];
  for await (const event of capModelStreamEvents(source(), limit, 0, state)) out.push(event);
  return out;
};

const truncation = (output: RunOutput): Record<string, unknown> | undefined =>
  output.outputTruncation as unknown as Record<string, unknown> | undefined;

describe("outputTruncation byte limit", () => {
  it("an answer over the byte limit is cut to the limit and marked byte_limit with limitBytes, keptBytes and originalBytes", async () => {
    const output = await run(answering("x".repeat(300_000)), agent(), { outputTruncation: LIMIT });
    expect(truncation(output)).toEqual({ reason: "byte_limit", limitBytes: LIMIT, keptBytes: LIMIT, originalBytes: 300_000 });
    expect(Buffer.byteLength(output.content as string, "utf8")).toBe(LIMIT);
  });

  it("an answer within the limit is unchanged, and with outputTruncation unset the library does not cap a 300000-byte answer", async () => {
    const small = await run(answering("short answer"), agent(), { outputTruncation: LIMIT });
    expect(small.content).toBe("short answer");
    expect(small.outputTruncation).toBeUndefined();
    const big = await run(answering("x".repeat(300_000)));
    expect(Buffer.byteLength(big.content as string, "utf8")).toBe(300_000);
    expect(big.outputTruncation).toBeUndefined();
    // Present limit, same answer: proves the option is the difference, not the fixture.
    const cut = await run(answering("x".repeat(300_000)), agent(), { outputTruncation: LIMIT });
    expect(truncation(cut)?.reason).toBe("byte_limit");
  });

  it("outputTruncation false keeps the whole answer, and true, 0, -1, 1.5, NaN and a string throw TypeError", async () => {
    const whole = await run(answering("x".repeat(300_000)), agent({ outputTruncation: 1000 }), { outputTruncation: false });
    expect(Buffer.byteLength(whole.content as string, "utf8")).toBe(300_000);
    expect(whole.outputTruncation).toBeUndefined();
    for (const bad of [true, 0, -1, 1.5, Number.NaN, "100"]) {
      await expect(run(answering("hello"), agent(), { outputTruncation: bad })).rejects.toBeInstanceOf(TypeError);
      await expect(run(answering("hello"), agent({ outputTruncation: bad as never }))).rejects.toBeInstanceOf(TypeError);
    }
  });

  it("the run option beats the agent spec, and the library ignores OMEGA_OUTPUT_TRUNCATION_BYTES", async () => {
    const before = process.env.OMEGA_OUTPUT_TRUNCATION_BYTES;
    process.env.OMEGA_OUTPUT_TRUNCATION_BYTES = "10";
    try {
      const text = "y".repeat(5000);
      const bySpec = await run(answering(text), agent({ outputTruncation: 1000 }));
      expect(truncation(bySpec)).toMatchObject({ reason: "byte_limit", limitBytes: 1000, keptBytes: 1000 });
      const byRun = await run(answering(text), agent({ outputTruncation: 1000 }), { outputTruncation: 2000 });
      expect(truncation(byRun)).toMatchObject({ reason: "byte_limit", limitBytes: 2000, keptBytes: 2000 });
      const none = await run(answering(text));
      expect(none.outputTruncation).toBeUndefined();
      expect(none.content).toBe(text);
    } finally {
      if (before === undefined) delete process.env.OMEGA_OUTPUT_TRUNCATION_BYTES; else process.env.OMEGA_OUTPUT_TRUNCATION_BYTES = before;
    }
  });

  it("a streamed answer emits one model.stream.truncated per attempt with limitBytes and turn in metadata, and no delta or raw chunk after it", async () => {
    const events: ModelStreamEvent[] = [];
    const output = await run(streaming(["a".repeat(60), "b".repeat(60), "c".repeat(60)]), agent(), {
      outputTruncation: 100,
      onModelStreamEvent: (event: ModelStreamEvent) => { events.push(event); }
    });
    const kinds = events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "model.stream.truncated")).toHaveLength(1);
    const at = kinds.indexOf("model.stream.truncated");
    expect(at).toBeGreaterThan(0);
    expect(events[at]?.metadata).toMatchObject({ limitBytes: 100, turn: 0 });
    expect(events[at]?.content).toBeUndefined();
    expect(kinds.slice(at + 1)).not.toContain("model.stream.delta");
    expect(kinds.slice(at + 1)).not.toContain("model.stream.raw");
    const completed = events.find((event) => event.kind === "model.stream.completed");
    expect(Buffer.byteLength(completed?.response?.content as string, "utf8")).toBe(100);
    expect(Buffer.byteLength(output.content as string, "utf8")).toBe(100);
    expect(truncation(output)).toMatchObject({ reason: "byte_limit", keptBytes: 100, originalBytes: 180 });
  });

  it("the cut keeps a surrogate pair split across two deltas whole or drops it whole, and counts multibyte text in UTF-8 bytes", async () => {
    const pair = "😀"; // 4 bytes
    const high = pair.slice(0, 1);
    const low = pair.slice(1);
    // 10 ASCII + a pair split across deltas: 14 bytes fit a 14-byte limit.
    const fits = await run(streaming(["a".repeat(10) + high, low, "tail"]), agent(), { outputTruncation: 14 });
    expect(fits.content).toBe("a".repeat(10) + pair);
    expect(truncation(fits)).toMatchObject({ keptBytes: 14, originalBytes: 18 });
    // A 13-byte limit cannot hold the pair: it drops whole, never half.
    const drops = await run(streaming(["a".repeat(10) + high, low, "tail"]), agent(), { outputTruncation: 13 });
    expect(drops.content).toBe("a".repeat(10));
    expect(truncation(drops)).toMatchObject({ keptBytes: 10, originalBytes: 18 });
    // Two-byte letters count 2 each.
    const accents = await run(answering("é".repeat(100)), agent(), { outputTruncation: 51 });
    expect(Buffer.byteLength(accents.content as string, "utf8")).toBe(50);
    expect(truncation(accents)).toMatchObject({ keptBytes: 50, originalBytes: 200 });
  });

  it("the provider stream is drained after the cut, so usage and a later tool call still arrive", async () => {
    const usage = { inputTokens: 7, outputTokens: 9, totalTokens: 16 };
    const events: ModelStreamEvent[] = [];
    let calls = 0;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      async generate(): Promise<ModelResponse> { throw new Error("Expected native stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        calls += 1;
        if (calls > 1) { yield { kind: "model.stream.completed", response: { content: "done" } }; return; }
        const toolCall = { id: "c1", name: "lookup", arguments: {} };
        yield { kind: "model.stream.delta", content: "z".repeat(500) };
        yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response: { content: "z".repeat(500), toolCalls: [toolCall], usage } };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register({ name: "lookup", description: "Fixture lookup.", inputSchema: { type: "object", properties: {} }, async execute() { return "ok"; } })
    });
    const output = await runtime.run(agent({ tools: ["lookup"], sandbox: { mode: "none" } }), { input: "go" }, {
      outputTruncation: 100,
      onModelStreamEvent: (event: ModelStreamEvent) => { events.push(event); }
    } as OmegaRuntimeRunOptions);
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("model.stream.truncated");
    expect(kinds.indexOf("model.stream.tool_call")).toBeGreaterThan(kinds.indexOf("model.stream.truncated"));
    expect(events.find((event) => event.kind === "model.stream.completed")?.response?.usage).toEqual(usage);
    expect(output.toolResults).toHaveLength(1);
    expect(output.usage?.totalTokens).toBeGreaterThanOrEqual(16);
  });

  it("a byte cut is not an output_limit stop: failOnOutputTruncation does not throw and the marker is byte_limit", async () => {
    const output = await run(answering("w".repeat(5000)), agent(), { outputTruncation: 1000, failOnOutputTruncation: true });
    expect(truncation(output)?.reason).toBe("byte_limit");
    expect(truncation(output)).not.toHaveProperty("providerStopReason");
  });

  it("a provider output_limit stop on a cut answer reports byte_limit with providerStopReason, and an uncut one stays output_limit", async () => {
    const stopped = { raw: { stopReason: "max_tokens" } };
    const both = await run(answering("v".repeat(5000), stopped), agent(), { outputTruncation: 1000 });
    expect(truncation(both)).toMatchObject({ reason: "byte_limit", providerStopReason: "max_tokens", keptBytes: 1000 });
    const providerOnly = await run(answering("short", stopped), agent(), { outputTruncation: 1000 });
    expect(truncation(providerOnly)).toEqual({ reason: "output_limit", providerStopReason: "max_tokens" });
    expect(providerOnly.content).toBe("short");
  });

  it("runOutputToJson keeps the byte_limit marker and its sizes", async () => {
    const output = await run(answering("u".repeat(5000)), agent(), { outputTruncation: 1000 });
    const toJson = (workflow as unknown as Record<string, unknown>).runOutputToJson as ((value: RunOutput) => Record<string, unknown>) | undefined;
    expect(typeof toJson).toBe("function");
    const json = toJson!(output);
    expect(json.outputTruncation).toEqual({ reason: "byte_limit", limitBytes: 1000, keptBytes: 1000, originalBytes: 5000 });
    const providerStop = toJson!({ ...output, outputTruncation: { reason: "output_limit", providerStopReason: "length" } });
    expect(providerStop.outputTruncation).toEqual({ reason: "output_limit", providerStopReason: "length" });
  });

  it("a byte_limit cut makes no continuation call, even with continueOnOutputTruncation", async () => {
    const continued = functionModel({ id: "fixture", respond: () => ({ content: "t".repeat(5000) }) });
    const output = await run(continued, agent(), { outputTruncation: 1000, continueOnOutputTruncation: true });
    expect(continued.calls).toBe(1);
    expect(truncation(output)?.reason).toBe("byte_limit");
  });

  it("native runJson returns the whole reply over the agent byte limit without a repair", async () => {
    const answer = { city: "é".repeat(1_000) };
    const content = JSON.stringify(answer);
    const model = functionModel({ id: "fixture", respond: () => ({ content }) });
    const app = createOmega({ streaming: "off", providers: [model], agents: [agent({ outputTruncation: 1_000 })] });

    const result = await app.runJson("weather?", { output: jsonObjectOutput({ city: "string" }), maxRepairs: 2 });
    expect(result.value).toEqual(answer);
    expect(result.run.content).toBe(content);
    expect(result.run.outputTruncation).toBeUndefined();
    expect(result.repairs).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("streamed native runJson returns the whole reply over the call byte limit with includeRaw", async () => {
    const answer = { city: "é".repeat(1_000) };
    const content = JSON.stringify(answer);
    const events: ModelStreamEvent[] = [];
    const model = streaming([content.slice(0, 700), content.slice(700)]);
    const app = createOmega({ streaming: "auto", providers: [model], agents: [agent()] });

    const result = await app.runJson("weather?", {
      output: jsonObjectOutput({ city: "string" }), strategy: "native", includeRaw: true, outputTruncation: 1_000,
      maxRepairs: 2, onModelStreamEvent: (event) => { events.push(event); }
    });
    expect(result.parsingError).toBeNull();
    expect(result.parsed).toEqual(answer);
    expect(result.raw.content).toBe(content);
    expect(result.raw.outputTruncation).toBeUndefined();
    expect(events.map((event) => event.kind)).not.toContain("model.stream.truncated");
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content).join("")).toBe(content);
    expect(events.filter((event) => event.kind === "model.stream.completed")).toHaveLength(1);
  });

  it("native runJson accepts a repair reply over the byte limit after an actual parse failure", async () => {
    const answer = { city: "p".repeat(5_000) };
    const model = functionModel({ id: "fixture", respond: (_request, { call }) => ({ content: call === 1 ? "not JSON" : JSON.stringify(answer) }) });
    const app = createOmega({ providers: [model], agents: [agent({ outputTruncation: 1_000 })] });

    const result = await app.runJson("weather?", { output: jsonObjectOutput({ city: "string" }), maxRepairs: 2 });
    expect(result.value).toEqual(answer);
    expect(result.repairs).toBe(1);
    expect(model.calls).toBe(2);
  });

  it("native runJson rejects an invalid call byte limit before making a model call", async () => {
    const model = functionModel({ id: "fixture", respond: () => ({ content: '{"city":"Paris"}' }) });
    const app = createOmega({ providers: [model], agents: [agent()] });

    await expect(app.runJson("weather?", { output: jsonObjectOutput({ city: "string" }), outputTruncation: 0 })).rejects.toBeInstanceOf(TypeError);
    expect(model.calls).toBe(0);
  });

  it("tool strategy keeps final_answer arguments over the byte limit", async () => {
    const answer = { city: "p".repeat(5_000) };
    const model = functionModel({ id: "fixture", respond: () => ({
      content: "draft ".repeat(500), toolCalls: [{ id: "c1", name: "final_answer", arguments: answer }]
    }) });
    const app = createOmega({ streaming: "off", providers: [model], agents: [agent()] });

    const result = await app.runJson("weather?", { output: jsonObjectOutput({ city: "string" }), strategy: "tool", outputTruncation: 1_000 });
    expect(result.value).toEqual(answer);
    expect(result.run.content).toBe(JSON.stringify(answer));
    expect(result.run.outputTruncation).toBeUndefined();
    expect(result.repairs).toBe(0);
    expect(model.calls).toBe(1);
  });
  it("a byte cut on an answer the provider also stopped at its cap asks for no second model call under continueOnOutputTruncation", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(): Promise<ModelResponse> { calls += 1; return { content: "x".repeat(2_000), raw: { stop_reason: "max_tokens" } }; }
    };
    const output = await run(provider, agent(), { outputTruncation: 1_000, continueOnOutputTruncation: true });
    expect(calls).toBe(1);
    expect(truncation(output)).toMatchObject({ reason: "byte_limit", limitBytes: 1_000, originalBytes: 2_000, providerStopReason: "max_tokens" });
  });

  it("a raw chunk carrying the crossing delta is held back, and the completed response's raw keeps only finish reasons", async () => {
    const a = "a".repeat(60), b = "b".repeat(60);
    const out = await capped([
      { kind: "model.stream.raw", raw: { chunk: a } },
      { kind: "model.stream.delta", content: a },
      { kind: "model.stream.raw", raw: { chunk: b } },
      { kind: "model.stream.delta", content: b },
      { kind: "model.stream.raw", raw: { type: "tail" } },
      { kind: "model.stream.completed", response: { content: a + b, raw: { stop_reason: "end_turn", text: a + b } } }
    ], 100);
    expect(out.filter((event) => event.kind === "model.stream.raw")).toEqual([{ kind: "model.stream.raw", raw: { chunk: a } }]);
    expect(JSON.stringify(out)).not.toContain("b".repeat(41));
    expect(out.find((event) => event.kind === "model.stream.completed")?.response?.raw).toEqual({ finishReasons: ["end_turn"] });
  });

  it("a cut response reaches onModelResponse with a raw that keeps only finish reasons, not the uncut answer", async () => {
    const seen: unknown[] = [];
    const output = await run(answering("x".repeat(5000), { raw: { stop_reason: "end_turn", body: "x".repeat(5000) } }), agent(), {
      outputTruncation: 1000,
      onModelResponse: (response: ModelResponse) => { seen.push(response.raw); }
    });
    expect(truncation(output)?.reason).toBe("byte_limit");
    expect(seen).toEqual([{ finishReasons: ["end_turn"] }]);
  });

  it("an empty string delta still passes the byte cap before the cut, so it stays authoritative over completed content", async () => {
    const out = await capped([
      { kind: "model.stream.delta", content: "" },
      { kind: "model.stream.completed", response: { content: "ignored completion" } }
    ], 1000);
    expect(out.filter((event) => event.kind === "model.stream.delta")).toEqual([{ kind: "model.stream.delta", content: "" }]);
  });

  it("app.run forwards outputTruncation to the runtime run", async () => {
    const model = functionModel({ id: "fixture", respond: () => ({ content: "s".repeat(5000) }) });
    const app = createOmega({ providers: [model], agents: [agent()], defaultAgent: "answer" });
    const output = await app.run("go", { outputTruncation: 1000 });
    expect(truncation(output)).toEqual({ reason: "byte_limit", limitBytes: 1000, keptBytes: 1000, originalBytes: 5000 });
  });
});
