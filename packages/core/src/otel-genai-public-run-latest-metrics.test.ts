import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import { agent, createOmega, tool } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";

const AGENT_DURATION = "gen_ai.invoke_agent.duration";
const TOOL_DURATION = "gen_ai.execute_tool.duration";
const RETRIEVAL_DURATION = "gen_ai.retrieval.duration";
const LATEST_DURATIONS = [AGENT_DURATION, TOOL_DURATION, RETRIEVAL_DURATION];
const CLIENT_DURATION = "gen_ai.client.operation.duration";
const TOKENS = "gen_ai.client.token.usage";
const MEMORY_TEXT = "The orbit ledger reference is ORBIT-47.";
const TOOL_TEXT = "Lookup confirmed ORBIT-47 in the fixture ledger.";
const ANSWER = "The orbit ledger reference is ORBIT-47; lookup confirmed.";

type Point = {
  attributes: Array<{ key: string; value: { stringValue: string } }>;
  count: string;
  sum: number;
};
type Metric = {
  name: string;
  unit: string;
  histogram: { aggregationTemporality: number; dataPoints: Point[] };
};
type Payload = { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Metric[] }> }> };
const posts: Array<{ url: string; init: RequestInit; body: unknown }> = [];

beforeEach(() => {
  posts.length = 0;
  vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", undefined);
  // Advance wall and monotonic clocks together, only inside real provider/tool/search calls.
  // Keep setImmediate real: OTLP trace encoding intentionally yields through it.
  vi.useFakeTimers({
    now: new Date("2026-01-01T00:00:00.000Z"),
    toFake: ["Date", "performance", "setInterval", "clearInterval", "setTimeout", "clearTimeout"]
  });
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init: RequestInit) => {
    posts.push({ url: String(url), init, body: JSON.parse(String(init.body)) as unknown });
    return new Response(null, { status: 200 });
  }));
});

afterEach(async () => {
  try {
    await closeDefaultTraceEgress();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

function metric(metrics: Metric[], name: string): Metric {
  const matches = metrics.filter(item => item.name === name);
  expect(matches, name).toHaveLength(1);
  return matches[0]!;
}

function attributes(point: Point) {
  return Object.fromEntries(point.attributes.map(({ key, value }) => [key, value.stringValue]));
}

/** The same public run in every case; only the exporter's opt-in changes. */
async function publicRun(optIn?: string) {
  const resolution = resolveDefaultTraceSinkDetail({
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid",
    OTEL_METRIC_EXPORT_INTERVAL: "60000",
    OTEL_SEMCONV_STABILITY_OPT_IN: optIn
  });
  expect(resolution.egress).toBeDefined();

  // A real local store, not a fabricated recall result. Disable optional model selection and
  // embedding so exactly the two scripted agent turns run, without any provider/network setup.
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false, selector: null });
  const saved = await memory.put({
    scope: "workspace", workspaceId: "metrics-workspace", content: MEMORY_TEXT,
    tags: [], importance: 0.5
  });
  const search = memory.search.bind(memory);
  const recall = vi.spyOn(memory, "search").mockImplementation(async (...args) => {
    const results = await search(...args);
    vi.advanceTimersByTime(160);
    return results;
  });
  const executedQueries: string[] = [];
  const lookup = tool({
    name: "lookup", description: "Look up a reference in the fixture ledger.",
    inputSchema: { query: "string" },
    execute: ({ query }: { query: string }) => {
      executedQueries.push(query);
      vi.advanceTimersByTime(640);
      return { confirmation: TOOL_TEXT };
    }
  });
  const model = scriptedModel({
    id: "metrics-fixture",
    turns: [
      () => {
        vi.advanceTimersByTime(120);
        return {
          toolCalls: [{ id: "lookup-call", name: "lookup", arguments: { query: "orbit ledger" } }],
          usage: { inputTokens: 16, outputTokens: 4 }
        };
      },
      () => {
        vi.advanceTimersByTime(200);
        return { content: ANSWER, usage: { inputTokens: 16, outputTokens: 4 } };
      }
    ]
  });
  const assistant = agent({
    id: "metrics-agent", name: "Metrics assistant", model: model.id,
    instructions: "Use the remembered reference and verify it with lookup.",
    tools: [lookup],
    memory: {
      enabled: true, scopes: ["workspace"], topK: 1,
      retrieval: { answerTimeSelection: false },
      writeUserMessages: false, writeAssistantMessages: false
    }
  });
  const app = createOmega({
    providers: [model], agents: [assistant], memory, trace: resolution.sink, autoTracing: false
  });
  const wallStart = Date.now();
  const monotonicStart = performance.now();
  const output = await app.run("Look up the orbit ledger reference.", { workspaceId: "metrics-workspace" });
  const walltimeMs = Date.now() - wallStart;
  expect(walltimeMs).toBe(1120);
  expect(performance.now() - monotonicStart).toBe(walltimeMs);

  // These checks make omission controls non-vacuous: both runs still recalled, executed and answered.
  expect(recall).toHaveBeenCalledTimes(1);
  expect(recall.mock.calls[0]![0]).toMatchObject({ scopes: ["workspace"], workspaceId: "metrics-workspace", limit: 1 });
  expect(output.memoriesRecalled).toHaveLength(1);
  expect(output.memoriesRecalled![0]).toMatchObject({ id: saved.id, content: MEMORY_TEXT });
  expect(model.calls).toBe(2);
  expect(model.requests).toHaveLength(2);
  expect(JSON.stringify(model.requests[0]!.messages)).toContain(MEMORY_TEXT);
  expect(JSON.stringify(model.requests[1]!.messages.filter(message => message.role === "tool"))).toContain(TOOL_TEXT);
  expect(executedQueries).toEqual(["orbit ledger"]);
  expect(output.toolResults).toHaveLength(1);
  expect(output.toolResults[0]).toMatchObject({
    id: "lookup-call", name: "lookup", ok: true, content: { confirmation: TOOL_TEXT }
  });
  expect(output.content).toBe(ANSWER);

  await resolution.egress!.flush();
  await closeDefaultTraceEgress();
  const metricPosts = posts.filter(post => post.body !== null && typeof post.body === "object" && Object.hasOwn(post.body, "resourceMetrics"));
  expect(metricPosts).toHaveLength(1);
  const post = metricPosts[0]!;
  expect(post.url).toBe("http://collector.invalid/v1/metrics");
  expect(post.init.method).toBe("POST");
  expect(new Headers(post.init.headers).get("content-type")).toBe("application/json");
  const metrics = (post.body as Payload).resourceMetrics.flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics));

  // Legacy instruments must remain real observations in all three cases, not just empty definitions.
  const duration = metric(metrics, CLIENT_DURATION);
  expect(duration).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
  expect(duration.histogram.dataPoints).toHaveLength(1);
  expect(duration.histogram.dataPoints[0]!.count).toBe("2");
  expect(duration.histogram.dataPoints[0]!.sum).toBeCloseTo(0.32);
  const tokens = metric(metrics, TOKENS);
  expect(tokens).toMatchObject({ unit: "{token}", histogram: { aggregationTemporality: 2 } });
  expect(tokens.histogram.dataPoints).toHaveLength(2);
  for (const [type, sum] of [["input", 32], ["output", 8]] as const) {
    expect(tokens.histogram.dataPoints.find(point => attributes(point)["gen_ai.token.type"] === type))
      .toMatchObject({ count: "2", sum });
  }
  return { metrics, walltimeSeconds: walltimeMs / 1000 };
}

describe("latest GenAI operation metrics from a public createOmega run", () => {
  it("exports one agent, tool and retrieval duration with the exact latest-semconv opt-in, retaining legacy metrics", async () => {
    const { metrics, walltimeSeconds } = await publicRun("gen_ai_latest_experimental");
    for (const [name, seconds] of [[AGENT_DURATION, 1.12], [TOOL_DURATION, 0.64], [RETRIEVAL_DURATION, 0.16]] as const) {
      const item = metric(metrics, name);
      expect(item).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
      expect(item.histogram.dataPoints).toHaveLength(1);
      const point = item.histogram.dataPoints[0]!;
      expect(point.count).toBe("1");
      expect(point.sum).toBeCloseTo(seconds);
      expect(point.sum).toBeGreaterThan(0);
      expect(point.sum).toBeLessThanOrEqual(walltimeSeconds);
    }
  });

  it("CONTROL: omits all three latest operation metrics without opt-in, retaining legacy metrics for the same run", async () => {
    const { metrics } = await publicRun();
    for (const name of LATEST_DURATIONS) expect(metrics.some(item => item.name === name), name).toBe(false);
    expect(metrics.map(item => item.name).sort()).toEqual([CLIENT_DURATION, TOKENS].sort());
  });

  it("CONTROL: rejects a near-miss opt-in suffix, retaining legacy metrics for the same run", async () => {
    const { metrics } = await publicRun("gen_ai_latest_experimental_suffix");
    for (const name of LATEST_DURATIONS) expect(metrics.some(item => item.name === name), name).toBe(false);
    expect(metrics.map(item => item.name).sort()).toEqual([CLIENT_DURATION, TOKENS].sort());
  });
});
