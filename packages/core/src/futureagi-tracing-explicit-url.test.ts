import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFutureAgiTraceSinkFromEnv, FutureAgiTraceSink } from "./futureagi-tracing.js";

// W4-A09-5: a proxy accepts only the configured ingestion route. All requests use
// this in-memory fetch; the credentials and trace events are synthetic.
const credentials = { apiKey: "synthetic-api-key", secretKey: "synthetic-secret-key" };
const env = { FI_API_KEY: credentials.apiKey, FI_SECRET_KEY: credentials.secretKey };

function collectorAt(expectedUrl: string): { fetch: typeof globalThis.fetch; urls: string[] } {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    return new Response("{}", { status: url === expectedUrl ? 200 : 404 });
  };
  return { fetch, urls };
}

async function expectDeliveredRun(sink: FutureAgiTraceSink, urls: string[], expectedUrl: string): Promise<void> {
  try {
    sink.record({
      id: "explicit-url-start",
      traceId: "explicit-url-trace",
      runId: "explicit-url-run",
      kind: "run.started",
      timestamp: "2026-11-09T00:00:00.000Z",
      data: { agentId: "route-test" }
    });
    sink.record({
      id: "explicit-url-finish",
      traceId: "explicit-url-trace",
      runId: "explicit-url-run",
      kind: "run.finished",
      timestamp: "2026-11-09T00:00:01.000Z",
      data: {}
    });
    await sink.flush();
    expect(urls).toEqual([expectedUrl]);
    expect(sink.stats()).toMatchObject({ exported: 1, failedPosts: 0, queued: 0, dropped: { post_failed: 0 } });
  } finally {
    sink.close();
  }
}

beforeEach(() => {
  // The factory's process policy must not depend on the test runner's shell.
  vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("W4-A09-5: Future AGI traces URLs are complete endpoints", () => {
  it.each([
    "http://collector.test:4318/custom-ingest",
    "http://collector.test:4318/custom-ingest/",
    "http://collector.test:4318/custom-ingest?project=demo&route=a%2Fb",
    "http://collector.test:4318/custom-ingest/?project=demo&route=a%2Fb"
  ])("delivers a finished trace to the explicit URL verbatim: %s", async (url) => {
    const { fetch, urls } = collectorAt(url);
    const sink = new FutureAgiTraceSink({ ...credentials, url, fetch, flushOnExit: false });
    await expectDeliveredRun(sink, urls, url);
  });

  it("delivers to a verbatim URL override supplied through the environment factory", async () => {
    const url = "http://collector.test:4318/custom-ingest/?project=demo&route=a%2Fb";
    const { fetch, urls } = collectorAt(url);
    const sink = createFutureAgiTraceSinkFromEnv(
      { ...env, FI_BASE_URL: "http://unused.test:4318" },
      { url, fetch, flushOnExit: false }
    );
    if (sink === undefined) throw new Error("Synthetic tracing configuration must create a sink");
    await expectDeliveredRun(sink, urls, url);
  });

  it("keeps the default Future AGI ingestion URL when no URL is supplied", async () => {
    const url = "https://api.futureagi.com/tracer/v1/traces";
    const { fetch, urls } = collectorAt(url);
    const sink = new FutureAgiTraceSink({ ...credentials, fetch, flushOnExit: false });
    await expectDeliveredRun(sink, urls, url);
  });

  it("keeps an explicit URL that already ends in the standard traces path", async () => {
    const url = "http://collector.test:4318/tracer/v1/traces";
    const { fetch, urls } = collectorAt(url);
    const sink = new FutureAgiTraceSink({ ...credentials, url, fetch, flushOnExit: false });
    await expectDeliveredRun(sink, urls, url);
  });

  it("still appends the Future AGI ingestion path to an environment base URL", async () => {
    const url = "http://collector.test:4318/tracer/v1/traces";
    const { fetch, urls } = collectorAt(url);
    const sink = createFutureAgiTraceSinkFromEnv(
      { ...env, FI_BASE_URL: "http://collector.test:4318/" },
      { fetch, flushOnExit: false }
    );
    if (sink === undefined) throw new Error("Synthetic tracing configuration must create a sink");
    await expectDeliveredRun(sink, urls, url);
  });
});
