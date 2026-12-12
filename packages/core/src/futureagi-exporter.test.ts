/**
 * TRACE-FI — `FutureAgiTraceExporter`: which keys go where, and the run content it holds.
 *
 * Keyless: every POST goes to an injected `fetch`, and the Future AGI variables are set by the test
 * (`vitest.setup.ts` clears the developer's own).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { traceEventDetail, withTraceEventDetail } from "./trace-detail.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

const ENV_KEYS = { FI_API_KEY: "env-api-key-123", FI_SECRET_KEY: "env-secret-key-456" } as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject): TraceEvent {
  seq += 1;
  return { id: `evt_${String(seq)}`, traceId: "trace-x", runId: "run-x", kind, timestamp: new Date(Date.UTC(2026, 9, 4, 0, 0, seq)).toISOString(), data };
}

function recordingFetch(): { fetch: typeof fetch; posts: Array<{ url: string; headers: Headers; body: string }> } {
  const posts: Array<{ url: string; headers: Headers; body: string }> = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    posts.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    return new Response("{}", { status: 200 });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, posts };
}

function oneRun(): TraceEvent[] {
  return [
    withTraceEventDetail(event("run.started", { agentId: "desk" }), () => ({ agentName: "Desk", input: "Where is A-1042?" })),
    withTraceEventDetail(event("run.finished", {}), () => ({ output: "It has shipped." }))
  ];
}

function stubKeys(extra: Record<string, string> = {}): void {
  for (const [name, value] of Object.entries({ ...ENV_KEYS, ...extra })) vi.stubEnv(name, value);
}

describe("the keys the exporter sends", () => {
  it("never sends the environment's Future AGI keys to an endpoint the caller chose", async () => {
    stubKeys();
    const { fetch, posts } = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ endpoint: "http://127.0.0.1:4318/v1/traces", fetch });
    await exporter.export(oneRun());
    exporter.close();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers.get("x-api-key")).toBeNull();
    expect(posts[0]!.headers.get("x-secret-key")).toBeNull();
    expect(posts[0]!.body).not.toContain(ENV_KEYS.FI_SECRET_KEY);
  });

  it("sends the environment's keys to the environment's Future AGI URL, given or not", async () => {
    stubKeys({ FI_BASE_URL: "http://127.0.0.1:9000/" });
    const { fetch, posts } = recordingFetch();
    for (const options of [{}, { endpoint: "http://127.0.0.1:9000/tracer/v1/traces" }]) {
      const exporter = new FutureAgiTraceExporter({ ...options, fetch });
      await exporter.export(oneRun());
      exporter.close();
    }
    expect(posts.map((post) => post.url)).toEqual(["http://127.0.0.1:9000/tracer/v1/traces", "http://127.0.0.1:9000/tracer/v1/traces"]);
    for (const post of posts) {
      expect(post.headers.get("x-api-key")).toBe(ENV_KEYS.FI_API_KEY);
      expect(post.headers.get("x-secret-key")).toBe(ENV_KEYS.FI_SECRET_KEY);
    }
  });

  it("sends keys passed as options to any endpoint", async () => {
    stubKeys();
    const { fetch, posts } = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ endpoint: "http://127.0.0.1:4318/v1/traces", apiKey: "own-api", secretKey: "own-secret", fetch });
    await exporter.export(oneRun());
    exporter.close();
    expect(posts[0]!.headers.get("x-api-key")).toBe("own-api");
    expect(posts[0]!.headers.get("x-secret-key")).toBe("own-secret");
  });
});

describe("the run content the exporter holds", () => {
  it("omits prompt and answer content by default (privacy-safe opt-in)", async () => {
    const { fetch, posts } = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ apiKey: "a", secretKey: "b", fetch });
    const events = oneRun();
    await exporter.export(events);
    exporter.close();
    expect(JSON.parse(posts[0]!.body)).toBeDefined();
    expect(posts[0]!.body).not.toContain("Where is A-1042?");
    for (const item of events) expect(traceEventDetail(item)).toBeUndefined();
  });

  it("lets go of each exported event's content once the request is built", async () => {
    const { fetch, posts } = recordingFetch();
    const exporter = new FutureAgiTraceExporter({ apiKey: "a", secretKey: "b", captureContent: true, fetch });
    const events = oneRun();
    expect(traceEventDetail(events[0]!)).toBeDefined();
    await exporter.export(events);
    exporter.close();
    expect(JSON.parse(posts[0]!.body)).toBeDefined();
    expect(posts[0]!.body).toContain("Where is A-1042?");
    for (const item of events) expect(traceEventDetail(item)).toBeUndefined();
  });
});
