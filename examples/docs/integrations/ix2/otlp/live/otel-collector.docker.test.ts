// Live: the OTLP page's example, connect-a-collector.ts, sends its run to a real OpenTelemetry
// Collector. The Collector prints every span with its debug exporter and forwards them, as protobuf,
// to a real Arize Phoenix; the test reads the trace back from both: the Collector's log and
// Phoenix's REST API. The model replies are recorded; the Collector and Phoenix are real.
//
//   docker network create omega-otel
//   docker run -d --name omega-phoenix --network omega-otel --network-alias phoenix -m 1g \
//     -p 127.0.0.1:62606:6006 arizephoenix/phoenix:version-20.19.0
//   docker run -d --name omega-otelcol --network omega-otel -m 256m -p 127.0.0.1:62418:4318 \
//     -v "$PWD/examples/docs/integrations/ix2/otlp/live/otel-collector-live.yaml:/etc/otelcol/config.yaml:ro" \
//     otel/opentelemetry-collector:0.161.0
//   until curl -sf http://127.0.0.1:62606/healthz >/dev/null; do sleep 2; done   # Phoenix takes up to a minute or so
//   OMEGA_TEST_OTELCOL_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/otel-collector.docker.test.ts
//   docker rm -f omega-otelcol omega-phoenix && docker network rm omega-otel
//
// OMEGA_TEST_OTELCOL_URL, OMEGA_TEST_OTELCOL_CONTAINER and OMEGA_TEST_PHOENIX_URL override the
// defaults. Without the Collector or Phoenix the live tests are skipped (and fail with
// OMEGA_TEST_OTELCOL_REQUIRED=1); the config test needs no service.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../connect-a-collector-output.ts";
import { main } from "../connect-a-collector.ts";
import { liveGate, matchCaptured, poll, spanTree, type LiveSpan } from "./live-backends.ts";

const COLLECTOR = process.env.OMEGA_TEST_OTELCOL_URL ?? "http://127.0.0.1:62418";
const CONTAINER = process.env.OMEGA_TEST_OTELCOL_CONTAINER ?? "omega-otelcol";
const PHOENIX = process.env.OMEGA_TEST_PHOENIX_URL ?? "http://127.0.0.1:62606";
const LIVE_CONFIG = readFileSync(new URL("./otel-collector-live.yaml", import.meta.url), "utf8");
const PAGE_CONFIG = readFileSync(new URL("../collector/otel-collector-config.yaml", import.meta.url), "utf8");
// Both must answer: the Collector at once, Phoenix only after it has started (about a minute).
const skip =
  (await liveGate("The Collector", `${COLLECTOR}/v1/traces`, "OMEGA_TEST_OTELCOL_REQUIRED")) ||
  (await liveGate("Phoenix", `${PHOENIX}/healthz`, "OMEGA_TEST_OTELCOL_REQUIRED"));

/** One exporter's block from a Collector config, comments removed: its line and the indented lines under it. */
function exporterBlock(config: string, name: string): string {
  const lines = config.split("\n").map((line) => line.replace(/\s+#.*$/, ""));
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.ok(start >= 0, `no ${name} exporter`);
  const end = lines.findIndex((line, index) => index > start && !line.startsWith("    "));
  return lines.slice(start, end).join("\n");
}

test("the live config forwards with the page's Phoenix exporter, unchanged, beside a debug exporter", () => {
  assert.equal(exporterBlock(LIVE_CONFIG, "otlp_http/phoenix"), exporterBlock(PAGE_CONFIG, "otlp_http/phoenix"));
  assert.match(LIVE_CONFIG, /exporters: \[debug, otlp_http\/phoenix\]/);
  assert.match(LIVE_CONFIG, /endpoint: 0\.0\.0\.0:4318/);
});

/** Run the example against the Collector; return the run id and what the exporter counted. */
async function runThroughCollector() {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: COLLECTOR, OTEL_SERVICE_NAME: "order-desk" };
  const { result: { result, stats } } = await withReplay({ exchanges: RECORDED }, () => main(env));
  assert.equal(stats.exported, 6);
  assert.equal(stats.failedPosts, 0);
  return result.id;
}

/** The debug exporter's spans for `runId`, parsed from the Collector's log. */
function collectorSpans(runId: string): LiveSpan[] | undefined {
  // The Collector writes its log, the debug exporter's output included, to stderr.
  const logs = spawnSync("docker", ["logs", CONTAINER], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(logs.status, 0, logs.stderr);
  const log = `${logs.stdout}${logs.stderr}`;
  const field = (block: string, label: string) => new RegExp(`^\\s*${label}\\s*: ?(.*)$`, "m").exec(block)?.[1]?.trim();
  const time = (value: string | undefined) => Date.parse(value!.replace(" +0000 UTC", "Z").replace(" ", "T"));
  const blocks = log.split(/^Span #\d+$/m).slice(1).filter((block) => block.includes(`omega.run.id: Str(${runId})`));
  if (blocks.length < 6) return undefined;
  return blocks.map((block) => ({
    name: field(block, "Name")!,
    spanId: field(block, "ID")!,
    parentId: field(block, "Parent ID") || undefined,
    traceId: field(block, "Trace ID")!,
    start: time(field(block, "Start time")),
    end: time(field(block, "End time")),
    details: [`kind=${field(block, "Kind")}`]
  }));
}

interface PhoenixSpan {
  name: string;
  context: { trace_id: string; span_id: string };
  parent_id: string | null;
  span_kind: string;
  start_time: string;
  end_time: string;
  attributes: Record<string, unknown>;
}

/** Phoenix's spans for `runId` in the order-desk project, once all six are stored. */
async function phoenixSpans(runId: string): Promise<LiveSpan[] | undefined> {
  // A refused or reset connection means Phoenix is not serving yet: return nothing, so poll retries.
  const response = await fetch(`${PHOENIX}/v1/projects/order-desk/spans?limit=1000`).catch(() => undefined);
  if (response?.status !== 200) return undefined;
  const { data } = (await response.json()) as { data: PhoenixSpan[] };
  const spans = data.filter((span) => span.attributes["omega.run.id"] === runId);
  if (spans.length < 6) return undefined;
  return spans.reverse().map((span) => ({
    name: span.name,
    spanId: span.context.span_id,
    parentId: span.parent_id ?? undefined,
    traceId: span.context.trace_id,
    start: Date.parse(span.start_time),
    end: Date.parse(span.end_time),
    details: [
      `span_kind=${span.span_kind}`,
      ...["llm.model_name", "llm.token_count.total", "tool.name"]
        .filter((key) => span.attributes[key] !== undefined)
        .map((key) => `${key}=${String(span.attributes[key])}`)
    ]
  }));
}

test("the Collector accepts Omega's JSON, logs every span and forwards them to Phoenix", { skip }, async (t) => {
  t.mock.method(console, "log", () => {});
  const runId = await runThroughCollector();
  const inCollector = await poll(async () => collectorSpans(runId), 20_000);
  const inPhoenix = await poll(() => phoenixSpans(runId), 30_000);
  assert.equal(inCollector[0]!.traceId, inPhoenix[0]!.traceId, "one trace id from Omega to Phoenix");

  const lines = [
    "collector (debug exporter):",
    ...spanTree(inCollector),
    "phoenix: GET /v1/projects/order-desk/spans found the run",
    ...spanTree(inPhoenix)
  ];
  matchCaptured(new URL("./captured/otel-collector.txt", import.meta.url), lines);
});

test("Phoenix itself refuses Omega's JSON with 415: the reason for the Collector", { skip }, async () => {
  const response = await fetch(`${PHOENIX}/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceSpans: [] })
  });
  assert.equal(response.status, 415);
});
