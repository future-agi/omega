import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OTEL_SERVICE_NAME } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

// Real loopback HTTP; synthetic cgroup/process readings. No exporter imports, mocked fetch,
// fake timers, external collector, provider or network outside this process.
const TOKEN = Buffer.alloc(32, 48).toString("base64url");
const PRIVATE_HEADER = "fixture-collector-credential";
const FAILURE = "omega_metrics_export_failures_total";
const DURATION = "omega_http_response_duration_seconds";
const ENV_KEYS = ["OTEL_METRICS_EXPORTER", "OTEL_SDK_DISABLED", "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "OTEL_EXPORTER_OTLP_TIMEOUT",
  "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT", "OTEL_METRIC_EXPORT_INTERVAL", "OTEL_SERVICE_NAME", "OMEGA_INSTANCE_ID"];
type Stats = Record<string, number | { instance: string }>;
type Sample = { stats: Stats; text: string };
type Point = { timeUnixNano: string; startTimeUnixNano?: string; asDouble?: number; count?: string; sum?: number };
type Metric = { name: string; description: string; sum?: { isMonotonic: boolean; aggregationTemporality: number; dataPoints: Point[] };
  gauge?: { dataPoints: Point[] }; summary?: { dataPoints: Point[] } };
type Payload = { resourceMetrics: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
  scopeMetrics: Array<{ scope: { name: string }; metrics: Metric[] }> }> };
type Capture = { method: string; path: string; headers: IncomingHttpHeaders; payload: Payload; at: number; sample?: Sample };
const cleanups: Array<() => void | Promise<void>> = [];
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeEach(() => { for (const key of ENV_KEYS) vi.stubEnv(key, undefined); });
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function one<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  const value = items[0];
  if (value === undefined) throw new Error("Expected one fixture item");
  return value;
}
function metrics(post: Capture): Metric[] { return one(one(post.payload.resourceMetrics).scopeMetrics).metrics; }
function metric(post: Capture, name: string): Metric {
  const value = metrics(post).find((item) => item.name === name);
  expect(value, name).toBeDefined();
  if (value === undefined) throw new Error(`Missing metric ${name}`);
  return value;
}
async function until(assertion: () => void | Promise<void>) {
  await vi.waitFor(assertion, { timeout: 1200, interval: 10 });
}

async function collector() {
  const posts: Capture[] = [];
  const errors: unknown[] = [];
  const state: { status: number; hang: boolean; sample?: () => Promise<Sample> } = { status: 200, hang: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.once("end", () => {
      void (async () => {
        const post: Capture = { method: req.method ?? "", path: req.url ?? "", headers: req.headers,
          payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Payload, at: Date.now() };
        if (state.sample !== undefined) post.sample = await state.sample();
        posts.push(post);
        if (!state.hang) { res.writeHead(state.status); res.end(PRIVATE_HEADER); }
      })().catch((error: unknown) => { errors.push(error); res.end(); });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  };
  cleanups.push(close);
  const received = async (count = 1) => {
    await until(() => { expect(errors).toEqual([]); expect(posts.length).toBeGreaterThanOrEqual(count); });
    const post = posts[count - 1];
    if (post === undefined) throw new Error("Missing collector request");
    return post;
  };
  return { url, posts, state, close, received };
}

function enabled(url: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_METRIC_EXPORT_INTERVAL: "50", ...extra };
}
async function serve(env: NodeJS.ProcessEnv | null = {}, populated = false) {
  const root = mkdtempSync(join(tmpdir(), "omega-metrics-export-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  if (populated) for (const [name, value] of Object.entries({ "memory.max": "1048576", "memory.current": "262144",
    "cpu.max": "200000 100000", "cpu.stat": "usage_usec 2500000\nthrottled_usec 125000\n" })) writeFileSync(join(root, name), value);
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: 1, token: TOKEN }, origins: new ServeOriginPolicy([]), studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), draining: () => false,
    cgroupRoot: root, ...(env === null ? {} : { env }),
    ...(populated ? { worker: () => ({ state: "ready", generation: 3, inFlight: 2 }) } : {})
  });
  let closed = false;
  const close = async (timeoutMs = 200) => { if (!closed) { closed = true; await front.close(timeoutMs); } };
  cleanups.push(close);
  const send = (pathname: string, accept = "application/json") => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${front.port}${pathname}`, {
      agent: false, headers: { authorization: `Bearer ${TOKEN}`, accept }
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
  const sample = async (): Promise<Sample> => {
    const json = await send("/metrics/runtime");
    const text = await send("/metrics/runtime", "text/plain");
    expect(json.status).toBe(200);
    expect(text.status).toBe(200);
    return { stats: JSON.parse(json.body) as Stats, text: text.body };
  };
  return { close, send, sample };
}

function stderr() { return vi.spyOn(process.stderr, "write").mockImplementation(() => true); }

describe("optional runtime OTLP/HTTP JSON push over loopback", () => {
  it("CONTROL: a traces endpoint alone stays off, including final close and ambient metrics opt-in", async () => {
    const c = await collector();
    vi.stubEnv("OTEL_METRICS_EXPORTER", "otlp");
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", c.url);
    const f = await serve({ OTEL_EXPORTER_OTLP_ENDPOINT: c.url, OTEL_METRIC_EXPORT_INTERVAL: "50" });
    await pause(180);
    expect((await f.send("/health")).status).toBe(200);
    expect((await f.sample()).stats[FAILURE]).toBeUndefined();
    await f.close();
    expect(c.posts).toEqual([]);
  });

  it.each(["none", "otlpish"])("CONTROL: exporter list %s does not enable OTLP", async (exporter) => {
    const c = await collector();
    const f = await serve(enabled(c.url, { OTEL_METRICS_EXPORTER: exporter }));
    await pause(180);
    await f.close();
    expect(c.posts).toEqual([]);
  });

  it("CONTROL: opt-in without an endpoint stays off", async () => {
    const f = await serve({ OTEL_METRICS_EXPORTER: "otlp", OTEL_METRIC_EXPORT_INTERVAL: "50" });
    await pause(160);
    expect((await f.sample()).stats[FAILURE]).toBeUndefined();
    await f.close();
  });

  it("CONTROL: OTEL_SDK_DISABLED=true suppresses intervals and final export", async () => {
    const c = await collector();
    const f = await serve(enabled(c.url, { OTEL_SDK_DISABLED: "true" }));
    await pause(180);
    await f.close();
    expect(c.posts).toEqual([]);
  });

  it("exports every present reading with HELP, OTLP types, stable values, resource identity and cumulative timestamps", async () => {
    const log = stderr();
    const intervals = vi.spyOn(globalThis, "setInterval");
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 2500000, system: 500000 });
    vi.spyOn(process, "memoryUsage").mockReturnValue({ rss: 4096, heapUsed: 1024, heapTotal: 2048, external: 0, arrayBuffers: 0 });
    vi.stubEnv("OMEGA_INSTANCE_ID", "ambient-instance");
    const c = await collector();
    const f = await serve(enabled(`${c.url}/`, { OTEL_METRICS_EXPORTER: "console, otlp ", OTEL_SERVICE_NAME: "fixture-service",
      OMEGA_INSTANCE_ID: "configured-instance", OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer%20${PRIVATE_HEADER},x-fixture=hello%20world` }), true);
    expect((await f.send("/health")).status).toBe(200);
    c.state.sample = f.sample; // Scrape the same interval while its export request is being received.
    const prior = c.posts.length;
    const post = await c.received(prior + 1);
    expect(post).toMatchObject({ method: "POST", path: "/v1/metrics" });
    expect(post.headers["content-type"]).toBe("application/json");
    expect(post.headers.authorization).toBe(`Bearer ${PRIVATE_HEADER}`);
    expect(post.headers["x-fixture"]).toBe("hello world");
    const resource = one(post.payload.resourceMetrics);
    expect(resource.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "fixture-service" } },
      { key: "service.instance.id", value: { stringValue: "configured-instance" } }
    ]);
    expect(one(resource.scopeMetrics).scope).toEqual({ name: "@omega/agent-server" });
    const sample = post.sample;
    expect(sample).toBeDefined();
    if (sample === undefined) throw new Error("Missing same-interval scrape");
    expect(sample.stats.omega_instance_info).toEqual({ instance: "configured-instance" });
    const numeric = Object.entries(sample.stats).filter(([name, value]) => typeof value === "number" && !name.startsWith(`${DURATION}_`));
    expect(metrics(post).map(({ name }) => name).sort()).toEqual([...numeric.map(([name]) => name), DURATION].sort());
    const starts = new Set<string | undefined>();
    for (const [name, value] of numeric) {
      const item = metric(post, name);
      expect(sample.text).toContain(`# HELP ${name} ${item.description}\n`);
      expect(item.description.length).toBeGreaterThan(0);
      const counter = name.endsWith("_total");
      expect(Object.keys(item).filter((key) => ["sum", "gauge", "summary"].includes(key))).toEqual([counter ? "sum" : "gauge"]);
      const data = counter ? item.sum : item.gauge;
      if (data === undefined) throw new Error(`Missing OTLP data for ${name}`);
      const point = one(data.dataPoints);
      expect(point.asDouble).toBe(value);
      expect(point.timeUnixNano).toMatch(/^\d+$/);
      if (counter) {
        expect(item.sum).toMatchObject({ isMonotonic: true, aggregationTemporality: 2 });
        expect(point.startTimeUnixNano).toMatch(/^\d+$/);
        expect(BigInt(point.startTimeUnixNano ?? "0")).toBeLessThanOrEqual(BigInt(point.timeUnixNano));
        starts.add(point.startTimeUnixNano);
      }
    }
    const duration = metric(post, DURATION);
    expect(duration.sum).toBeUndefined();
    expect(duration.gauge).toBeUndefined();
    expect(sample.text).toContain(`# HELP ${DURATION} ${duration.description}\n`);
    expect(one(duration.summary?.dataPoints ?? [])).toMatchObject({ count: String(sample.stats[`${DURATION}_count`]), sum: sample.stats[`${DURATION}_sum`] });
    expect(starts.size).toBe(1);
    const second = await c.received(prior + 2);
    expect(one(metric(second, "omega_process_cpu_user_seconds_total").sum?.dataPoints ?? []).startTimeUnixNano).toBe([...starts][0]);
    expect(second.at - post.at).toBeGreaterThanOrEqual(20);
    const intervalIndex = intervals.mock.calls.findIndex((args) => args[1] === 50);
    expect(intervalIndex).toBeGreaterThanOrEqual(0);
    const timer = intervals.mock.results[intervalIndex]?.value as ReturnType<typeof setInterval> | undefined;
    expect(timer?.hasRef()).toBe(false);
    expect(log).not.toHaveBeenCalled();
    delete c.state.sample; // Final export happens while the front listener is closing.
  });

  it("metrics-specific endpoint, headers and http/json protocol override their common settings", async () => {
    const c = await collector();
    await serve(enabled(`${c.url}/unused`, { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${c.url}/exact?fixture=1`,
      OTEL_EXPORTER_OTLP_HEADERS: "x-common=must-not-send", OTEL_EXPORTER_OTLP_METRICS_HEADERS: "x-specific=exact%20value",
      OTEL_EXPORTER_OTLP_PROTOCOL: "grpc", OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/json" }));
    const post = await c.received();
    expect(post.path).toBe("/exact?fixture=1");
    expect(post.headers["x-specific"]).toBe("exact value");
    expect(post.headers["x-common"]).toBeUndefined();
  });

  it("uses process.env only when env is absent, defaults service name and omits unavailable readings", async () => {
    const c = await collector();
    for (const [key, value] of Object.entries(enabled(`${c.url}/v1/metrics`))) vi.stubEnv(key, value);
    vi.stubEnv("OMEGA_INSTANCE_ID", "process-instance");
    const f = await serve(null);
    const post = await c.received();
    expect(post.path).toBe("/v1/metrics");
    expect(one(post.payload.resourceMetrics).resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: DEFAULT_OTEL_SERVICE_NAME } },
      { key: "service.instance.id", value: { stringValue: "process-instance" } }
    ]);
    const names = metrics(post).map(({ name }) => name);
    expect(names.some((name) => name.startsWith("omega_worker_") || name.startsWith("omega_container_"))).toBe(false);
    expect(names).not.toContain("omega_instance_info");
    expect((await f.sample()).stats.omega_instance_info).toEqual({ instance: "process-instance" });
  });

  it.each([
    ["OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "http/protobuf"], ["OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "grpc"],
    ["OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"], ["OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"]
  ])("%s=%s warns exactly once without exporting or leaking header values", async (variable, protocol) => {
    const log = stderr();
    const c = await collector();
    const f = await serve(enabled(c.url, { [variable]: protocol, OTEL_EXPORTER_OTLP_HEADERS: `authorization=${PRIVATE_HEADER}` }));
    await pause(180);
    await f.close();
    expect(c.posts).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    const message = String(log.mock.calls[0]?.[0]);
    expect(message).toContain(variable);
    expect(message).toContain("http/json");
    expect(message.split("\n")).toHaveLength(2);
    expect(message.endsWith("\n")).toBe(true);
    for (const value of [PRIVATE_HEADER, TOKEN, "authorization"]) expect(message).not.toContain(value);
  });

  it("counts a collector 500 once, serves 200 and sends the failure counter in the next cumulative export without retries or logs", async () => {
    const log = stderr();
    const c = await collector();
    c.state.status = 500;
    const f = await serve(enabled(c.url, { OTEL_METRIC_EXPORT_INTERVAL: "200", OTEL_EXPORTER_OTLP_HEADERS: `authorization=${PRIVATE_HEADER}` }));
    await c.received();
    await until(async () => { expect((await f.sample()).stats[FAILURE]).toBe(1); });
    c.state.status = 200;
    expect((await f.send("/health")).status).toBe(200);
    await pause(25);
    expect(c.posts).toHaveLength(1); // No immediate retry of the rejected POST.
    const next = await c.received(2);
    expect(one(metric(next, FAILURE).sum?.dataPoints ?? []).asDouble).toBe(1);
    expect(metric(next, FAILURE).sum).toMatchObject({ isMonotonic: true, aggregationTemporality: 2 });
    const sample = await f.sample();
    expect(sample.stats[FAILURE]).toBe(1);
    expect(sample.text).toContain(`# TYPE ${FAILURE} counter\n${FAILURE} 1\n`);
    expect(log).not.toHaveBeenCalled();
  });

  it("counts closed-port failures without affecting serving or another server's metrics", async () => {
    const log = stderr();
    const c = await collector();
    await c.close();
    const f = await serve(enabled(c.url));
    await until(async () => { expect((await f.sample()).stats[FAILURE]).toBeGreaterThanOrEqual(1); });
    expect((await f.send("/health")).status).toBe(200);
    const other = await serve();
    expect((await other.sample()).stats[FAILURE]).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["OTEL_EXPORTER_OTLP_METRICS_TIMEOUT", "OTEL_EXPORTER_OTLP_TIMEOUT"])("%s bounds stalled POSTs with AbortSignal.timeout", async (variable) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const c = await collector();
    c.state.hang = true;
    const f = await serve(enabled(c.url, { OTEL_METRIC_EXPORT_INTERVAL: "100", OTEL_EXPORTER_OTLP_TIMEOUT: "2000", [variable]: "25" }));
    await c.received();
    await until(async () => { expect((await f.sample()).stats[FAILURE]).toBeGreaterThanOrEqual(1); });
    expect(timeout).toHaveBeenCalledWith(25);
    expect((await f.send("/health")).status).toBe(200);
  });

  it("skips periodic exports while a previous export is still in flight against a stalled collector", async () => {
    const c = await collector();
    c.state.hang = true;
    const f = await serve(enabled(c.url, { OTEL_METRIC_EXPORT_INTERVAL: "50", OTEL_EXPORTER_OTLP_TIMEOUT: "10000" }));
    await c.received();
    await new Promise((resolve) => setTimeout(resolve, 500)); // About ten intervals while the first POST stalls.
    expect(c.posts).toHaveLength(1);
    expect((await f.send("/health")).status).toBe(200);
  });

  it.each(["0", "-1", "NaN", "Infinity", "1.5", "50junk", "2147483648"])("invalid interval %s falls back to 60000ms", async (value) => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const c = await collector();
    const f = await serve(enabled(c.url, { OTEL_METRIC_EXPORT_INTERVAL: value }));
    expect(intervals.mock.calls.some((args) => args[1] === 60000)).toBe(true);
    await pause(75);
    expect(c.posts).toEqual([]);
    await f.close();
    expect(c.posts).toHaveLength(1);
  });

  it.each(["0", "-1", "NaN", "Infinity", "1.5", "50junk", "2147483648"])("invalid timeout %s falls back to 10000ms", async (value) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const c = await collector();
    await serve(enabled(c.url, { OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: value, OTEL_EXPORTER_OTLP_TIMEOUT: "25" }));
    await c.received();
    expect(timeout).toHaveBeenCalledWith(10000);
  });

  it("unset interval and timeout use 60000ms and 10000ms defaults", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const c = await collector();
    const f = await serve({ OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
    expect(intervals.mock.calls.some((args) => args[1] === 60000)).toBe(true);
    await f.close(15000);
    expect(c.posts).toHaveLength(1);
    expect(timeout).toHaveBeenCalledWith(10000);
  });

  it("close attempts one final export and stops the unref'd interval", async () => {
    const c = await collector();
    const f = await serve(enabled(c.url));
    await c.received();
    const before = c.posts.length;
    await f.close();
    expect(c.posts).toHaveLength(before + 1);
    await pause(180);
    expect(c.posts).toHaveLength(before + 1);
  });

  it("close aborts an in-flight POST and bounds the final attempt by the close timeout", async () => {
    const log = stderr();
    const c = await collector();
    c.state.hang = true;
    const f = await serve(enabled(c.url, { OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: "10000" }));
    await c.received();
    const before = c.posts.length;
    const start = Date.now();
    await f.close(80);
    expect(Date.now() - start).toBeLessThan(500);
    expect(c.posts).toHaveLength(before + 1);
    await pause(180);
    expect(c.posts).toHaveLength(before + 1);
    expect(log).not.toHaveBeenCalled();
  });
});
