import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import { toOtelSpans } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";
import type { ModelUsage, TraceEvent } from "./types.js";

const TTFT = "gen_ai.response.time_to_first_chunk";
const DETAILS = [
  ["gen_ai.usage.cache_read.input_tokens", 60],
  ["gen_ai.usage.cache_write.input_tokens", 20],
  ["gen_ai.usage.reasoning.output_tokens", 5]
] as const;
// ModelUsage output is visible output; GenAI output must include the separate reasoning count.
const BASIC_USAGE = { inputTokens: 100, outputTokens: 25, totalTokens: 125 };
const DETAILED_USAGE = {
  ...BASIC_USAGE, cacheReadInputTokens: 60, cacheWriteInputTokens: 20, reasoningTokens: 5, totalTokens: 130
};
const CONTENT = "fixture answer";
const EPOCH = 1_700_000_000_000;
type Format = "GenAI export" | "OTLP spans";
let elapsed = 0;

beforeEach(() => {
  elapsed = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Keep span timestamps and the monotonic TTFT clock in step, without real sleeps.
async function delay(ms: number): Promise<void> {
  elapsed += ms;
  vi.setSystemTime(EPOCH + elapsed);
  await Promise.resolve();
}

async function runFixture(stream: boolean, usage: ModelUsage): Promise<readonly TraceEvent[]> {
  const model = functionModel({
    id: "public-telemetry-fixture", stream,
    respond: async () => {
      await delay(125);
      return { content: CONTENT, usage: { ...usage } };
    }
  });
  const generate = vi.spyOn(model, "generate");
  const trace = new InMemoryTraceSink();
  const assistant = agent({
    id: "public-telemetry", name: "Fixture", model: model.id, instructions: "Answer briefly.", memory: false
  });
  const app = createOmega({
    providers: [model], agents: [assistant], defaultAgent: assistant.id, trace, contextCapture: "off"
  });
  const result = await app.run("Give a fixture answer.", {
    onModelStreamEvent: async event => {
      // Presentation follows receipt, so completion is later than the first chunk.
      if (event.kind === "model.stream.delta" && event.metadata?.synthetic !== true) await delay(50);
    }
  });
  expect(result.content).toBe(CONTENT);
  expect(model.calls).toBe(1);
  expect(generate).toHaveBeenCalledTimes(stream ? 0 : 1);
  expect(trace.events.filter(event => event.kind === "model.requested")).toHaveLength(1);
  expect(trace.events.filter(event => event.kind === "model.responded")).toHaveLength(1);
  // These are real provider stream events, not handwritten trace events or synthetic generate callbacks.
  expect(trace.events.filter(event => event.kind === "model.stream.delta")).toHaveLength(stream ? 2 : 0);
  expect(trace.events.filter(event => event.kind === "model.stream.completed")).toHaveLength(stream ? 1 : 0);
  return trace.events;
}

function chatOf<T extends { readonly name: string }>(spans: readonly T[]): T {
  const chats = spans.filter(span => span.name.startsWith("chat "));
  expect(chats).toHaveLength(1);
  return chats[0]!;
}

function exportedChat(events: readonly TraceEvent[], format: Format) {
  if (format === "GenAI export") {
    const chat = chatOf(toOpenTelemetryGenAIExport(events).spans);
    expect(chat.status.code).toBe("OK");
    return {
      attributes: chat.attributes,
      ttft: chat.attributes[TTFT],
      durationSeconds: (Date.parse(chat.endTime) - Date.parse(chat.startTime)) / 1000
    };
  }
  const chat = chatOf(toOtelSpans(events));
  expect(chat.status.code).toBe(1);
  const attributes = Object.fromEntries(chat.attributes.map(({ key, value }) => [key, value]));
  const timing = attributes[TTFT];
  return {
    attributes,
    // TTFT is an OTLP double (seconds), not an integer or string.
    ttft: timing !== undefined && "doubleValue" in timing ? timing.doubleValue : undefined,
    durationSeconds: Number(BigInt(chat.endTimeUnixNano) - BigInt(chat.startTimeUnixNano)) / 1_000_000_000
  };
}

function expectTiming(chat: ReturnType<typeof exportedChat>): void {
  expect(Object.hasOwn(chat.attributes, TTFT)).toBe(true);
  expect(typeof chat.ttft).toBe("number");
  expect(Number.isFinite(chat.ttft)).toBe(true);
  expect(chat.ttft).toBeGreaterThanOrEqual(0);
  expect(chat.ttft).toBeLessThanOrEqual(chat.durationSeconds);
  expect(chat.ttft).toBeCloseTo(0.125, 6);
  expect(chat.durationSeconds).toBeCloseTo(0.225, 6);
}

function expectUsage(chat: ReturnType<typeof exportedChat>, format: Format, detailed: boolean): void {
  const expected = {
    "gen_ai.usage.input_tokens": 100,
    "gen_ai.usage.output_tokens": detailed ? 30 : 25,
    "gen_ai.usage.total_tokens": detailed ? 130 : 125,
    ...(detailed ? Object.fromEntries(DETAILS) : {})
  };
  for (const [key, value] of Object.entries(expected)) {
    expect(chat.attributes[key], key).toEqual(format === "OTLP spans" ? { intValue: String(value) } : value);
  }
}

describe.each(["GenAI export", "OTLP spans"] as const)("public run TTFT and usage via %s", format => {
  it("exports streamed first-chunk timing and exact cache/reasoning usage", async () => {
    const chat = exportedChat(await runFixture(true, DETAILED_USAGE), format);
    expectTiming(chat);
    expectUsage(chat, format, true);
  });

  it("CONTROL: omits TTFT for the same response from a non-streaming provider", async () => {
    const chat = exportedChat(await runFixture(false, DETAILED_USAGE), format);
    expect(Object.hasOwn(chat.attributes, TTFT)).toBe(false);
    expectUsage(chat, format, true);
  });

  it("CONTROL: omits missing cache/reasoning attributes rather than zero-filling", async () => {
    const chat = exportedChat(await runFixture(true, BASIC_USAGE), format);
    expectTiming(chat);
    expectUsage(chat, format, false);
    for (const [key] of DETAILS) expect(Object.hasOwn(chat.attributes, key), key).toBe(false);
  });
});
