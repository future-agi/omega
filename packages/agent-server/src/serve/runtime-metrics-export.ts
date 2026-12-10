import { DEFAULT_OTEL_SERVICE_NAME, parseOtlpHeaders } from "@omega/core";
import { DURATION_HELP, HELP, RESOURCE_HELP, type createRuntimeMetrics, type RuntimeMetricsSnapshot } from "./runtime-metrics.js";

const METADATA = { ...HELP, ...RESOURCE_HELP };
const nanoTime = () => (BigInt(Date.now()) * 1_000_000n).toString();
function milliseconds(raw: string | undefined, fallback: number): number {
  const value = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

function payload(snapshot: RuntimeMetricsSnapshot, service: string, startTimeUnixNano: string) {
  const timeUnixNano = nanoTime();
  const metrics: Record<string, unknown>[] = [];
  for (const [name, value] of Object.entries(snapshot)) {
    if (typeof value !== "number" || name.startsWith("omega_http_response_duration_seconds_")) continue;
    const [type, description] = METADATA[name as keyof typeof METADATA];
    const point = { timeUnixNano, asDouble: value };
    metrics.push({ name, description, ...(type === "counter"
      ? { sum: { isMonotonic: true, aggregationTemporality: 2, dataPoints: [{ ...point, startTimeUnixNano }] } }
      : { gauge: { dataPoints: [point] } }) });
  }
  metrics.push({ name: "omega_http_response_duration_seconds", description: DURATION_HELP,
    summary: { dataPoints: [{ startTimeUnixNano, timeUnixNano,
      count: String(snapshot.omega_http_response_duration_seconds_count), sum: snapshot.omega_http_response_duration_seconds_sum }] } });
  return { resourceMetrics: [{ resource: { attributes: [
    { key: "service.name", value: { stringValue: service } },
    { key: "service.instance.id", value: { stringValue: snapshot.omega_instance_info.instance } }
  ] }, scopeMetrics: [{ scope: { name: "@omega/agent-server" }, metrics }] }] };
}

/** Optional, per-front-server cumulative OTLP/HTTP JSON delivery; never shares meters or logs values. */
export function startRuntimeMetricsExport(runtime: ReturnType<typeof createRuntimeMetrics>, env: Readonly<NodeJS.ProcessEnv> = process.env) {
  if (!env.OTEL_METRICS_EXPORTER?.split(",").some((name) => name.trim() === "otlp")
    || env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return undefined;
  const specific = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim();
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim().replace(/\/+$/, "");
  const endpoint = specific || (base ? (base.endsWith("/v1/metrics") ? base : `${base}/v1/metrics`) : undefined);
  if (!endpoint) return undefined;
  const protocolVariable = env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL !== undefined
    ? "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL" : "OTEL_EXPORTER_OTLP_PROTOCOL";
  if (env[protocolVariable] !== undefined && env[protocolVariable] !== "http/json") {
    process.stderr.write(`${protocolVariable} supports only http/json; runtime metrics export disabled.\n`);
    return undefined;
  }
  const headers = parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS ?? env.OTEL_EXPORTER_OTLP_HEADERS);
  const timeout = milliseconds(env.OTEL_EXPORTER_OTLP_METRICS_TIMEOUT ?? env.OTEL_EXPORTER_OTLP_TIMEOUT, 10_000);
  const interval = milliseconds(env.OTEL_METRIC_EXPORT_INTERVAL, 60_000);
  const service = env.OTEL_SERVICE_NAME ?? DEFAULT_OTEL_SERVICE_NAME;
  const startTimeUnixNano = nanoTime();
  const pending = new Set<AbortController>();
  const post = async (timeoutMs: number): Promise<void> => {
    const controller = new AbortController();
    pending.add(controller);
    try {
      const requestHeaders = new Headers(headers);
      requestHeaders.set("content-type", "application/json");
      const response = await fetch(endpoint, { method: "POST", headers: requestHeaders,
        body: JSON.stringify(payload(runtime.snapshot(), service, startTimeUnixNano)),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]), redirect: "error" });
      await response.body?.cancel();
      if (!response.ok) runtime.exportFailed();
    } catch { runtime.exportFailed(); }
    finally { pending.delete(controller); }
  };
  // At most one periodic POST at a time: a stalled collector skips ticks instead of piling up requests.
  let periodic = false;
  const timer = setInterval(() => {
    if (periodic) return;
    periodic = true;
    void post(timeout).finally(() => { periodic = false; });
  }, interval);
  timer.unref();
  let stopped = false;
  let closing: Promise<void> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const controller of pending) controller.abort();
  };
  return { stop, close(timeoutMs: number): Promise<void> {
    stop();
    return closing ??= post(Math.min(timeout, Math.max(1, Math.floor(timeoutMs))));
  } };
}
