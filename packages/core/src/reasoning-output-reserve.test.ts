import { describe, expect, it } from "vitest";
import {
  DurableRunController, InMemoryDurableRunStore, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  collectModelStream, defineTool, modelRouter, modelStreamEventToJson, summarizeDurableRun
} from "./index.js";
import { createSpendBudgetLedger } from "./spend-budget.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import { modelResponseOutputCapStop } from "./model-finish-reason-output-cap.js";
import { modelResponseFinishReason } from "./model-finish-reason.js";
import { notRunToolTurn } from "./runtime-not-run-tool-turn.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Deterministic only: no network, credentials or model invocation. Reasoning and visible output
// are separate usage components, but the provider's hard cap bounds their sum.
const agent: AgentSpec = { id: "reasoning", name: "Reasoning", instructions: "Answer.", model: "fixture", tools: [], sandbox: { mode: "none" } };
const request: ModelRequest = { agent, messages: [{ role: "user", content: "Explain." }], modalities: ["text"], tools: [] };
const policy = { maxRunTokens: 20_000, priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } };
function scripted(respond: (request: ModelRequest) => ModelResponse): ModelProvider {
  return {
    id: "fixture", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    capabilities: modelCapabilitySetFrom({ reasoning: "yes" }, "user"),
    hardBudget: { estimateInputTokens: () => 60 },
    async generate(input) { return respond(input); },
    async *stream(input) {
      const response = respond(input);
      yield { kind: "model.stream.reasoning", content: "private reasoning" };
      yield { kind: "model.stream.delta", content: response.content };
      yield { kind: "model.stream.completed", response };
    }
  };
}
function routed(provider: ModelProvider, depth: number, streamLive: boolean): ModelProvider {
  for (let i = 0; i < depth; i++) provider = modelRouter({ id: `router-${i}`, providers: [provider], streamLive });
  return provider;
}

describe("reasoning headroom on routes without an output-limit declaration", () => {
  it("reserves combined headroom so a 980-token thought does not starve a 2,048-token answer", async () => {
    const caps: number[] = [];
    const provider = scripted((input) => {
      const cap = input.maxOutputTokens!;
      caps.push(cap);
      const outputTokens = Math.min(2048, cap - 980);
      return {
        content: outputTokens === 2048 ? "whole answer" : "short prefix",
        usage: { inputTokens: 60, reasoningTokens: 980, outputTokens, totalTokens: 1040 + outputTokens },
        raw: { finishReason: outputTokens === 2048 ? "STOP" : "MAX_TOKENS" }
      };
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), spendBudget: policy });
    const result = await runtime.run(agent, { input: "Explain." });
    expect(provider.limits).toBeUndefined();
    expect(caps).toEqual([8192]);
    expect(result.content).toBe("whole answer");
    expect(result.usage?.reasoningTokens).toBe(980);
    expect(result.outputTruncation).toBeUndefined();
  });

  it("does not override explicit caps, declared ceilings, unknown capabilities or affordability", async () => {
    const provider = scripted(() => ({ content: "unused" }));
    expect((await createSpendBudgetLedger({ policy }).reserve(provider, request)).maxOutputTokens).toBe(8192);
    expect((await createSpendBudgetLedger({ policy }).reserve(provider, { ...request, maxOutputTokens: 512 })).maxOutputTokens).toBe(512);
    expect((await createSpendBudgetLedger({ policy: { ...policy, reserveOutputTokens: 256 } }).reserve(provider, request)).maxOutputTokens).toBe(256);
    expect((await createSpendBudgetLedger({ policy }).reserve({ ...provider, limits: { outputTokens: { value: 2048, source: "user" } } }, request)).maxOutputTokens).toBe(2048);
    for (const value of ["no", "unknown"] as const) {
      expect((await createSpendBudgetLedger({ policy }).reserve({ ...provider, capabilities: modelCapabilitySetFrom({ reasoning: value }, "user") }, request)).maxOutputTokens).toBe(1024);
    }
    expect((await createSpendBudgetLedger({ policy: { ...policy, maxRunTokens: 1060 } }).reserve(provider, request)).maxOutputTokens).toBe(1000);
    expect((await createSpendBudgetLedger({ policy: { ...policy, maxRunUsd: 0.00406 } }).reserve(provider, request)).maxOutputTokens).toBeLessThanOrEqual(1000);
  });
});

for (const depth of [0, 1, 2]) {
  for (const mode of ["generate", "buffered", "live"] as const) {
    describe(`output-limit signal: router depth ${depth}, ${mode}`, () => {
      it.each(["length", "MAX_TOKENS"])("keeps %s explicit in the run, stream summary and terminal receipt", async (stop) => {
        const caps: number[] = [];
        const physical = scripted((input) => {
          const cap = input.maxOutputTokens!;
          caps.push(cap);
          return {
            content: "cut answer",
            usage: { inputTokens: 60, reasoningTokens: cap - 16, outputTokens: 16, totalTokens: cap + 60 },
            raw: mode === "generate" ? { choices: [{ finish_reason: stop }] } : { finishReason: stop }
          };
        });
        const provider = routed(physical, depth, mode === "live");
        const trace = new InMemoryTraceSink();
        const events: ModelStreamEvent[] = [];
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace,
          streaming: mode === "generate" ? "off" : "required", spendBudget: policy
        });
        const result = await runtime.run({ ...agent, model: provider.id }, { input: "Explain." }, {
          onModelStreamEvent: (event) => { events.push(event); }
        });
        const truncation = { reason: "output_limit", providerStopReason: stop };
        expect(caps).toEqual([8192]);
        expect(result.content).toBe("cut answer");
        expect(result.usage).toMatchObject({ outputTokens: 16, reasoningTokens: 8176 });
        expect(result.outputTruncation).toEqual(truncation);
        expect(result.metadata?.outputTruncated).toBe(true);
        expect(trace.events.find((event) => event.kind === "run.finished")?.data).toMatchObject({ outputTruncated: true, outputTruncation: truncation });
        if (mode !== "generate") {
          const summary = modelStreamEventToJson(events.find((event) => event.kind === "model.stream.completed")!);
          expect(summary.response).toMatchObject({ outputTruncation: truncation });
          expect(JSON.stringify(summary)).not.toContain("private reasoning");
        }
      });

      it("does not execute even a schema-valid call from a routed capped turn", async () => {
        const response: ModelResponse = { content: "cut", toolCalls: [{ id: "call", name: "read", arguments: {} }], raw: { stop_reason: "max_tokens" } };
        const provider = routed(scripted(() => response), depth, mode === "live");
        const answer = mode === "generate" ? await provider.generate(request) : await collectModelStream(provider.stream!(request));
        expect(modelResponseFinishReason(answer)).toBe("max_tokens");
        expect(modelResponseOutputCapStop(answer)).toBe("max_tokens");
        expect(notRunToolTurn(answer)).toMatchObject({ reason: "output_limit_stop", marker: { providerStopReason: "max_tokens" } });
        let calls = 0;
        let executions = 0;
        const runtimeProvider = routed(scripted(() => ++calls === 1
          ? { ...response, usage: { inputTokens: 60, reasoningTokens: 8000, outputTokens: 16, totalTokens: 8076 } }
          : { content: "recovered answer", raw: { finishReason: "STOP" }, usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 } }), depth, mode === "live");
        const tools = new ToolRegistry().register(defineTool({
          name: "read", description: "Read a fixture.", inputSchema: { type: "object", properties: {} },
          annotations: { readOnly: true }, execute: () => { executions++; return { ok: true }; }
        }));
        const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(runtimeProvider), tools,
          streaming: mode === "generate" ? "off" : "required", spendBudget: policy, maxTurns: 3 });
        const result = await runtime.run({ ...agent, model: runtimeProvider.id, tools: ["read"] }, { input: "Read." });
        expect(executions).toBe(0);
        expect(result.toolResults[0]).toMatchObject({ ok: false, metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "max_tokens" } });
        expect(result.content).toBe("recovered answer");
        expect(result.outputTruncation).toBeUndefined();
      });
    });
  }
}

it("persists the signal in durable output and both terminal receipts", async () => {
  const trace = new InMemoryTraceSink();
  const provider = scripted(() => ({ content: "cut answer", raw: { finishReason: "MAX_TOKENS" } }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace });
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime, trace, store });
  const record = await controller.start(agent, { input: "Explain." });
  const expected = { reason: "output_limit", providerStopReason: "MAX_TOKENS" };
  expect(record.output?.outputTruncation).toEqual(expected);
  expect(summarizeDurableRun(record).output).toMatchObject({ outputTruncation: expected });
  expect((await store.get(record.id))?.output?.outputTruncation).toEqual(expected);
  const finished = trace.events.filter((event) => event.kind === "run.finished");
  expect(finished).toHaveLength(2);
  for (const event of finished) expect(event.data).toMatchObject({ outputTruncated: true, outputTruncation: expected });
});

it("does not recurse forever on a cyclic router envelope or inspect arbitrary nested user data", () => {
  const raw: Record<string, unknown> = { modelRouter: {}, payload: { finishReason: "length" } };
  raw.providerRaw = raw;
  expect(modelResponseOutputCapStop({ content: "ok", raw })).toBeUndefined();
});
