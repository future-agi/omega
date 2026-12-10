// Live: the OTLP page's example, connect-a-collector.ts, sends its run straight to a real Grafana Tempo,
// and the test reads the trace back through Tempo's own API: a search by the run's omega.run.id tag,
// then the whole trace by its id. The model replies are recorded; Tempo is real. Tempo takes OTLP over
// HTTP with a JSON body on port 4318, so no Collector is needed.
//
//   docker run -d --name omega-tempo -m 512m -p 127.0.0.1:62319:4318 -p 127.0.0.1:62320:3200 \
//     -v "$PWD/examples/docs/integrations/ix2/otlp/live/tempo.yaml:/etc/tempo.yaml:ro" \
//     grafana/tempo:2.8.2 -config.file=/etc/tempo.yaml
//   until curl -sf http://127.0.0.1:62320/ready >/dev/null; do sleep 2; done   # about 15 seconds
//   OMEGA_TEST_TEMPO_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/tempo.docker.test.ts
//   docker rm -f omega-tempo
//
// OMEGA_TEST_TEMPO_OTLP and OMEGA_TEST_TEMPO_QUERY override the two URLs. Without Tempo the live test
// is skipped (and fails with OMEGA_TEST_TEMPO_REQUIRED=1); the config test needs no service.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../connect-a-collector-output.ts";
import { main } from "../connect-a-collector.ts";
import { liveGate, matchCaptured, poll, spanTree, type LiveSpan } from "./live-backends.ts";

const OTLP = process.env.OMEGA_TEST_TEMPO_OTLP ?? "http://127.0.0.1:62319";
const QUERY = process.env.OMEGA_TEST_TEMPO_QUERY ?? "http://127.0.0.1:62320";
const CAPTURED = new URL("./captured/tempo.txt", import.meta.url);
const CONFIG = readFileSync(new URL("./tempo.yaml", import.meta.url), "utf8");
const skip = await liveGate("Tempo", `${QUERY}/ready`, "OMEGA_TEST_TEMPO_REQUIRED");

/** An OTLP attribute as Tempo's JSON returns it. */
interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string | number; boolValue?: boolean; doubleValue?: number };
}
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: string | number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: OtlpAttribute[];
}
interface OtlpTrace {
  resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[];
  batches?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[];
}

/** The attributes the tree shows for each span, in this order, when the span has them. */
const SHOWN = ["gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.tool.name"];
const KINDS: Record<string, string> = { SPAN_KIND_INTERNAL: "internal", SPAN_KIND_CLIENT: "client", SPAN_KIND_SERVER: "server", "1": "internal", "3": "client", "2": "server" };

/** Tempo's JSON carries ids as base64 (the protobuf JSON mapping); the tree compares them as hex. */
function hexId(id: string | undefined): string | undefined {
  if (id === undefined || id === "") return undefined;
  return /^[0-9a-f]+$/i.test(id) && (id.length === 16 || id.length === 32) ? id.toLowerCase() : Buffer.from(id, "base64").toString("hex");
}

function attributeValue(attribute: OtlpAttribute): string {
  const value = attribute.value;
  return String(value.stringValue ?? value.intValue ?? value.boolValue ?? value.doubleValue ?? "");
}

function toLiveSpan(span: OtlpSpan): LiveSpan {
  const attributes = new Map((span.attributes ?? []).map((attribute) => [attribute.key, attributeValue(attribute)]));
  const kind = KINDS[String(span.kind ?? "")];
  return {
    name: span.name,
    spanId: hexId(span.spanId)!,
    parentId: hexId(span.parentSpanId),
    traceId: hexId(span.traceId)!,
    start: Number(BigInt(span.startTimeUnixNano) / 1000n),
    end: Number(BigInt(span.endTimeUnixNano) / 1000n),
    details: [...(kind !== undefined ? [`span.kind=${kind}`] : []), ...SHOWN.filter((key) => attributes.has(key)).map((key) => `${key}=${attributes.get(key)}`)]
  };
}

test("the Tempo config takes OTLP over HTTP on 4318 and serves the query API on 3200", () => {
  assert.match(CONFIG, /otlp:\n\s+protocols:\n\s+http:\n\s+endpoint: 0\.0\.0\.0:4318/);
  assert.match(CONFIG, /http_listen_port: 3200/);
});

test("Tempo stores the run as one trace and serves it back as a span tree", { skip }, async (t) => {
  t.mock.method(console, "log", () => {});
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: OTLP, OTEL_SERVICE_NAME: "order-desk" };
  const { result: { result, stats } } = await withReplay({ exchanges: RECORDED }, () => main(env));
  assert.equal(stats.exported, 6);
  assert.equal(stats.failedPosts, 0);

  // Tempo searches the traces its ingester holds; find this run by its omega.run.id tag (logfmt).
  const tags = encodeURIComponent(`omega.run.id=${result.id}`);
  const traceId = await poll(async () => {
    const response = await fetch(`${QUERY}/api/search?tags=${tags}&limit=1`);
    if (!response.ok) return undefined;
    const body = (await response.json()) as { traces?: { traceID: string }[] };
    return body.traces?.[0]?.traceID;
  }, 30_000);
  const trace = await poll(async () => {
    const response = await fetch(`${QUERY}/api/traces/${traceId}`);
    if (!response.ok) return undefined;
    const body = (await response.json()) as OtlpTrace;
    const groups = body.batches ?? body.resourceSpans ?? [];
    const spans = groups.flatMap((group) => (group.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []));
    return spans.length === 6 ? { groups, spans } : undefined;
  }, 30_000);

  const resource = (trace.groups[0]?.resource?.attributes ?? []).map((attribute) => `${attribute.key}=${attributeValue(attribute)}`).sort();
  const service = resource.find((entry) => entry.startsWith("service.name="))?.slice("service.name=".length);
  const lines = [
    "tempo: GET /api/search?tags=omega.run.id=<run> found the run",
    `service: ${service} (${resource.filter((entry) => !entry.startsWith("service.name=")).join(", ")})`,
    ...spanTree(trace.spans.map(toLiveSpan))
  ];
  assert.equal(service, "order-desk");
  assert.ok(lines.some((line) => line.includes("└─ execute_tool lookup_order")), lines.join("\n"));
  matchCaptured(CAPTURED, lines);
});
