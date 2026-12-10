import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { isRefusedModelRequest } from "./model-provider-http-error.js";
import { createSpendBudgetedModelProvider } from "./spend-budget.js";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import { AGENT, REQUEST, USAGE, answerStream, ledger, physical, sse, toolStream, wire } from "./t0-replay.fixture.js";
import type { ModelProvider } from "./types.js";

function runtime(provider: ModelProvider, tools: ToolRegistry, store = new InMemoryOmegaDurableTaskJournalStore()) {
  return new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, maxTurns: 3,
    streaming: "required", journal: { store, runId: "t0-replayed-request" } });
}
function effectRegistry(onEffect: () => void) {
  return new ToolRegistry({ validateInput: true }).register({ name: "effect", description: "Count a fixture side effect.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    execute: () => { onEffect(); return { ok: true }; } });
}

describe("T0 R2 interrupted tool streams and journal replay", () => {
  it("R2 tool fragments followed by disconnect never execute or automatically replay", async () => {
    const { provider: raw, bodies } = wire([() => toolStream(false)]);
    const { value } = ledger();
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(raw, {
      maxRetries: 2, sleep: async () => {}, isAdditionalReplaySafe: isRefusedModelRequest
    }), value);
    let effects = 0;
    const outcome = runtime(provider, effectRegistry(() => { effects++; })).run(AGENT, { input: "effect", sessionId: "t0-stream" });
    await expect(outcome).rejects.toMatchObject({ code: "MODEL_STREAM_INTERRUPTED" });
    expect(bodies).toHaveLength(1);
    expect(effects).toBe(0);
    expect(value.snapshot().totalTokens + value.reservedSnapshot().totalTokens).toBeGreaterThan(0);
  });

  it("R2 explicit reconnect of the same journal request after tool execution does not repeat the effect", async () => {
    const { provider: raw, bodies } = wire([
      () => toolStream(),
      () => sse([{ choices: [{ index: 0, delta: { content: "partial answer" } }] }], false),
      () => toolStream(),
      () => answerStream()
    ]);
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(raw, {
      maxRetries: 2, sleep: async () => {}, isAdditionalReplaySafe: isRefusedModelRequest
    }), value);
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let effects = 0;
    const tools = effectRegistry(() => { effects++; });
    const input = { input: "effect", sessionId: "t0-stream" };
    await expect(runtime(provider, tools, store).run(AGENT, input)).rejects.toMatchObject({ code: "MODEL_STREAM_INTERRUPTED" });
    expect(effects).toBe(1);
    const result = await runtime(provider, tools, store).run(AGENT, input);
    expect(result.content).toBe("done");
    expect(effects).toBe(1);
    expect(bodies).toHaveLength(4);
    expect(events.filter((event) => event.kind === "reserved")).toHaveLength(4);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(4);
    expect(result.toolResults.some((tool) => tool.metadata?.replayed === true)).toBe(true);
  });

  it("R2 typed dispatched uncertainty survives collection after visible output", async () => {
    const error = Object.assign(new Error("fixture socket closed"), { code: "ECONNRESET", metadata: { dispatched: true }, replaySafe: true });
    let calls = 0;
    const raw: ModelProvider = { ...physical(async () => ({ content: "unused" })),
      async *stream() { calls++; yield { kind: "model.stream.delta", content: "visible" }; throw error; } };
    const provider = createRetryingModelProvider(raw, { maxRetries: 3, sleep: async () => {} });
    await expect(collectModelStream(streamModelResponse(provider, REQUEST))).rejects.toBe(error);
    expect(calls).toBe(1);
    expect(error.metadata.dispatched).toBe(true);
  });

  it("R2 consumer cancellation settles one physical attempt without another dispatch", async () => {
    let calls = 0;
    let closed = false;
    const raw: ModelProvider = { ...physical(async () => ({ content: "unused" })), async *stream() {
      calls++;
      try { yield { kind: "model.stream.delta", content: "visible" }; yield { kind: "model.stream.completed", response: { content: "done", usage: USAGE } }; }
      finally { closed = true; }
    } };
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(raw, value);
    for await (const _event of provider.stream!(REQUEST)) break;
    expect(calls).toBe(1);
    expect(closed).toBe(true);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(1);
    expect(value.snapshot().totalTokens + value.reservedSnapshot().totalTokens).toBe(30);
  });

  it("R2 duplicate completed stream envelopes cannot double-charge", async () => {
    const event = { kind: "model.stream.completed", response: { content: "done", usage: USAGE } } as const;
    const raw: ModelProvider = { ...physical(async () => ({ content: "unused" })), async *stream() { yield event; yield event; } };
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(raw, value);
    // Duplicate delivery may be rejected; financial state must remain single-settled either way.
    await collectModelStream(provider.stream!(REQUEST)).catch(() => undefined);
    expect(events.filter((entry) => entry.kind === "settled")).toHaveLength(1);
    expect(value.snapshot().totalTokens).toBe(15);
  });
});
