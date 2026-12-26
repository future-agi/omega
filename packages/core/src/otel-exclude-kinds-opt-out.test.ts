/**
 * The opt-out for per-frame stream events on the two exporters that had none: `OMEGA_OTEL_EXCLUDE_KINDS` for
 * env-configured OTLP, and `FutureAgiTraceSinkOptions.excludeKinds`. Both add kinds to
 * `DEFAULT_OTEL_EXCLUDED_KINDS`; unset, blank or `[]` keeps today's default exactly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import { createFutureAgiTraceSinkFromEnv, FutureAgiTraceSink } from "./futureagi-tracing.js";
import {
  DEFAULT_OTEL_EXCLUDED_KINDS,
  resolveOtelEgressFromEnv,
  type OtelEgressSink,
} from "./otel-egress.js";
import { traceEvent } from "./tracing.js";
import type { TraceEvent } from "./types.js";

const RAW_FRAMES = 3;
const DELTAS = 2;

/** One streamed model call: a raw event per provider frame, a delta per content chunk. */
function streamedRun(traceId: string): TraceEvent[] {
  const runId = `run_${traceId}`;
  return [
    traceEvent(traceId, runId, "run.started", { agentId: "agent_exclude" }),
    traceEvent(traceId, runId, "model.requested", { turn: 1, model: "m" }),
    ...Array.from({ length: RAW_FRAMES }, () =>
      traceEvent(traceId, runId, "model.stream.raw", {
        turn: 1,
        model: "m",
        raw: { type: "object", keys: ["id"] },
      }),
    ),
    ...Array.from({ length: DELTAS }, (_, index) =>
      traceEvent(traceId, runId, "model.stream.delta", { turn: 1, text: `w${String(index)}` }),
    ),
    traceEvent(traceId, runId, "model.responded", { turn: 1, model: "m" }),
    traceEvent(traceId, runId, "run.finished", {
      toolResults: 0,
      learningItems: 0,
      memoriesWritten: 0,
    }),
  ];
}

function recordingFetch(): { fetch: typeof globalThis.fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response("{}", { status: 200 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, bodies };
}

/** Every span event name on the wire, across all POSTs. */
function wireEventNames(bodies: readonly string[]): string[] {
  const names: string[] = [];
  for (const body of bodies) {
    const parsed = JSON.parse(body) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ events?: Array<{ name: string }> }> }>;
      }>;
    };
    for (const resource of parsed.resourceSpans)
      for (const scope of resource.scopeSpans)
        for (const span of scope.spans) {
          for (const spanEvent of span.events ?? []) names.push(spanEvent.name);
        }
  }
  return names;
}

const count = (names: readonly string[], name: string): number =>
  names.filter((entry) => entry === name).length;

async function sendThroughEnv(
  env: Record<string, string>,
  overrides: Parameters<typeof resolveOtelEgressFromEnv>[1] = {},
) {
  const { fetch, bodies } = recordingFetch();
  const sink = resolveOtelEgressFromEnv(
    { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.test:4318", ...env },
    { fetch, flushOnExit: false, ...overrides },
  );
  expect(sink).toBeDefined();
  for (const event of streamedRun("trace_env")) sink!.record(event);
  await sink!.flush();
  const stats = sink!.stats();
  sink!.close();
  return { names: wireEventNames(bodies), stats };
}

describe("OMEGA_OTEL_EXCLUDE_KINDS (env-configured OTLP)", () => {
  it("unset, blank or only commas keeps the default: deltas withheld, raw frames on the root span", async () => {
    for (const env of [
      {},
      { OMEGA_OTEL_EXCLUDE_KINDS: "" },
      { OMEGA_OTEL_EXCLUDE_KINDS: "  " },
      { OMEGA_OTEL_EXCLUDE_KINDS: " , ," },
    ]) {
      const { names, stats } = await sendThroughEnv(env);
      expect(count(names, "omega.model.stream.raw")).toBe(RAW_FRAMES);
      expect(count(names, "omega.model.stream.delta")).toBe(0);
      expect(stats.dropped.kind_excluded).toBe(DELTAS);
    }
  });

  it("adds the listed kinds to the default list: raw frames and deltas both stay in the process", async () => {
    for (const value of ["model.stream.raw", " model.stream.raw , ,model.stream.raw "]) {
      const { names, stats } = await sendThroughEnv({ OMEGA_OTEL_EXCLUDE_KINDS: value });
      expect(count(names, "omega.model.stream.raw")).toBe(0);
      expect(count(names, "omega.model.stream.delta")).toBe(0);
      expect(names).toContain("omega.model.requested");
      expect(stats.dropped.kind_excluded).toBe(RAW_FRAMES + DELTAS);
    }
  });

  it("never re-enables the default kinds, even when the variable names only something else", async () => {
    const { names, stats } = await sendThroughEnv({
      OMEGA_OTEL_EXCLUDE_KINDS: "model.stream.reasoning",
    });
    expect(count(names, "omega.model.stream.delta")).toBe(0);
    expect(count(names, "omega.model.stream.raw")).toBe(RAW_FRAMES);
    expect(stats.dropped.kind_excluded).toBe(DELTAS);
  });

  it("a programmatic excludeKinds override wins over the variable (and keeps its replace semantics)", async () => {
    const { names, stats } = await sendThroughEnv(
      { OMEGA_OTEL_EXCLUDE_KINDS: "model.stream.raw" },
      { excludeKinds: [...DEFAULT_OTEL_EXCLUDED_KINDS] },
    );
    expect(count(names, "omega.model.stream.raw")).toBe(RAW_FRAMES);
    expect(stats.dropped.kind_excluded).toBe(DELTAS);
  });
});

describe("OMEGA_OTEL_EXCLUDE_KINDS and the shared default egress", () => {
  let seq = 0;
  const endpoint = (): string => {
    seq += 1;
    return `http://exclude-kinds-opt-out-${String(seq)}:4318`;
  };
  const bodies: string[] = [];

  beforeEach(() => {
    bodies.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body ?? ""));
        return new Response("{}", { status: 200 });
      }),
    );
  });

  afterEach(async () => {
    await closeDefaultTraceEgress();
    vi.unstubAllGlobals();
  });

  it("two configurations that differ only in the variable get different egress sinks; the same value shares one", () => {
    const url = endpoint();
    const unset = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: url }).egress;
    const raw = resolveDefaultTraceSinkDetail({
      OTEL_EXPORTER_OTLP_ENDPOINT: url,
      OMEGA_OTEL_EXCLUDE_KINDS: "model.stream.raw",
    }).egress;
    const rawAgain = resolveDefaultTraceSinkDetail({
      OTEL_EXPORTER_OTLP_ENDPOINT: url,
      OMEGA_OTEL_EXCLUDE_KINDS: "model.stream.raw",
    }).egress;
    expect(unset).toBeDefined();
    expect(raw).toBeDefined();
    expect(raw).not.toBe(unset);
    expect(rawAgain).toBe(raw);
    expect(resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: url }).egress).toBe(unset);
  });

  it("the default egress built with the variable withholds raw frames", async () => {
    const egress = resolveDefaultTraceSinkDetail({
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint(),
      OMEGA_OTEL_EXCLUDE_KINDS: "model.stream.raw",
    }).egress as OtelEgressSink;
    for (const event of streamedRun("trace_default_egress")) egress.record(event);
    await egress.flush();
    const names = wireEventNames(bodies);
    expect(names).toContain("omega.model.requested");
    expect(count(names, "omega.model.stream.raw")).toBe(0);
    expect(count(names, "omega.model.stream.delta")).toBe(0);
    expect(egress.stats().dropped.kind_excluded).toBe(RAW_FRAMES + DELTAS);
  });
});

describe("FutureAgiTraceSinkOptions.excludeKinds", () => {
  async function sendThroughFutureAgi(excludeKinds?: readonly string[]) {
    const { fetch, bodies } = recordingFetch();
    const sink = new FutureAgiTraceSink({
      apiKey: "fi-api-key-exclude",
      secretKey: "fi-secret-key-exclude",
      url: "http://fi.test/tracer/v1/traces",
      fetch,
      flushOnExit: false,
      ...(excludeKinds !== undefined ? { excludeKinds } : {}),
    });
    for (const event of streamedRun("trace_fi")) sink.record(event);
    await sink.flush();
    const stats = sink.stats();
    sink.close();
    return { names: wireEventNames(bodies), stats };
  }

  it("absent keeps today's default: raw frames reach the wire, deltas do not", async () => {
    const { names, stats } = await sendThroughFutureAgi();
    expect(count(names, "omega.model.stream.raw")).toBe(RAW_FRAMES);
    expect(count(names, "omega.model.stream.delta")).toBe(0);
    expect(stats.dropped.kind_excluded).toBe(DELTAS);
  });

  it('["model.stream.raw"] sends no raw frame and still no delta', async () => {
    const { names, stats } = await sendThroughFutureAgi(["model.stream.raw"]);
    expect(names).toContain("omega.model.requested");
    expect(count(names, "omega.model.stream.raw")).toBe(0);
    expect(count(names, "omega.model.stream.delta")).toBe(0);
    expect(stats.dropped.kind_excluded).toBe(RAW_FRAMES + DELTAS);
  });

  it("[] is the same as no option: it never re-enables the deltas", async () => {
    const none = await sendThroughFutureAgi();
    const empty = await sendThroughFutureAgi([]);
    expect(empty.names).toEqual(none.names);
    expect(empty.stats.dropped.kind_excluded).toBe(DELTAS);
    expect(count(empty.names, "omega.model.stream.delta")).toBe(0);
  });

  it("createFutureAgiTraceSinkFromEnv passes excludeKinds through its overrides", async () => {
    const { fetch, bodies } = recordingFetch();
    const sink = createFutureAgiTraceSinkFromEnv(
      {
        FI_API_KEY: "fi-api-key-exclude",
        FI_SECRET_KEY: "fi-secret-key-exclude",
        FI_TRACES_URL: "http://fi.test/tracer/v1/traces",
      },
      { excludeKinds: ["model.stream.raw"], fetch, flushOnExit: false },
    );
    expect(sink).toBeDefined();
    for (const event of streamedRun("trace_fi_env")) sink!.record(event);
    await sink!.flush();
    const stats = sink!.stats();
    sink!.close();
    const names = wireEventNames(bodies);
    expect(names).toContain("omega.model.requested");
    expect(count(names, "omega.model.stream.raw")).toBe(0);
    expect(count(names, "omega.model.stream.delta")).toBe(0);
    expect(stats.dropped.kind_excluded).toBe(RAW_FRAMES + DELTAS);
  });
});
