/**
 * Provider wrappers that expose their own `stream` whenever what they wrap has one (core's retry and tool-choice-none
 * recovery, the society's usage counter and run budget, the chat's deferred-tools wrapper) keep an internal call on
 * `generate` over a caller's layer that replaces only `generate`: `generateViaStream` through the wrapper runs the
 * layer's `generate`, while the wrapper's own `stream()` still streams for a main turn.
 */
import { describe, expect, it } from "vitest";
import {
  collectModelStream,
  createRetryingModelProvider,
  generateViaStream,
  withToolChoiceNoneRecovery,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { createDeferredToolsProvider } from "../chat/deferred-tools-provider.js";
import { createSocietyRunBudget } from "./run-budget.js";
import { createUsageCountingProvider } from "./usage-counter.js";

const request: ModelRequest = {
  agent: { id: "member", name: "Member", instructions: "", model: "layered-model", tools: [] } as unknown as ModelRequest["agent"],
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"]
};

/** A transport that records which method each call reached, under a layer that replaces only `generate`. */
function generateOnlyLayer() {
  const calls: ("generate" | "stream")[] = [];
  let layerCalls = 0;
  const transport: ModelProvider = {
    id: "layered-model",
    supports: ["text"],
    billing: "free",
    async generate() {
      calls.push("generate");
      return { content: "answer" };
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      calls.push("stream");
      yield { kind: "model.stream.delta", content: "answer" };
      yield { kind: "model.stream.completed", response: { content: "answer" } };
    }
  };
  const layer = Object.create(transport, {
    generate: {
      value: (input: ModelRequest) => {
        layerCalls += 1;
        return transport.generate(input);
      }
    }
  }) as ModelProvider;
  return { layer, calls, layerCalls: () => layerCalls };
}

const wrappers: readonly { readonly name: string; readonly wrap: (layer: ModelProvider) => ModelProvider }[] = [
  { name: "core's retry wrapper", wrap: (layer) => createRetryingModelProvider(layer, { maxRetries: 0 }) },
  { name: "core's tool-choice-none recovery", wrap: (layer) => withToolChoiceNoneRecovery(layer) },
  { name: "the society's usage counter", wrap: (layer) => createUsageCountingProvider(layer) },
  { name: "the society's run budget", wrap: (layer) => createSocietyRunBudget({ tokens: 1_000_000 }, "layered-model").wrap(layer) },
  // A surface that withholds a tool, so the wrapper is applied (an empty one returns the provider unchanged).
  { name: "the chat's deferred-tools wrapper", wrap: (layer) => createDeferredToolsProvider(layer, { mode: "core", deferred: new Set(["browser_open"]), reason: "test" }) }
];

describe("a wrapper over a generate-only layer keeps internal calls on the layer's generate", () => {
  it.each(wrappers)("$name: generateViaStream runs the layer's generate; its own stream() still streams", async ({ wrap }) => {
    const internal = generateOnlyLayer();
    const wrapped = wrap(internal.layer);
    expect(wrapped.stream).toBeTypeOf("function");
    expect((await generateViaStream(wrapped, request)).content).toBe("answer");
    expect(internal.calls).toEqual(["generate"]);
    expect(internal.layerCalls()).toBe(1);

    const main = generateOnlyLayer();
    const streamed = wrap(main.layer);
    expect((await collectModelStream(streamed.stream!(request))).content).toBe("answer");
    expect(main.calls).toEqual(["stream"]);
    expect(main.layerCalls()).toBe(0);
  });
});
