// The collector contract: one OTLP/HTTP JSON POST per trace to <endpoint>/v1/traces, with the
// headers from OTEL_EXPORTER_OTLP_HEADERS, OTLP ids, enums and times, and only allowlisted attributes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main } from "./connect-a-collector.ts";
import { RECORDED, collectorEnv, main as output } from "./connect-a-collector-output.ts";

test("with no endpoint set there is no exporter, and the example says so", async () => {
  await assert.rejects(() => main({}), /Set OTEL_EXPORTER_OTLP_ENDPOINT/);
});

test("the run reaches the collector as one OTLP/HTTP JSON request", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startStandIn();
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(collectorEnv(collector.url)));
    assert.equal(result.result.content, "Order A-1042 has shipped.");
    assert.equal(result.stats.exported, 6);
    assert.equal(collector.requests.length, 1);
    const [post] = collector.requests;
    assert.equal(post!.method, "POST");
    assert.equal(post!.path, "/v1/traces");
    assert.equal(post!.headers["content-type"], "application/json");
    assert.equal(post!.headers.authorization, "Bearer collector-token", "the header value is percent-decoded");
    const spans = post!.body.resourceSpans[0].scopeSpans[0].spans as { attributes: { key: string }[]; events?: { attributes: { key: string }[] }[]; status: { code: number } }[];
    const keys = spans.flatMap((span) => [...span.attributes, ...(span.events ?? []).flatMap((event) => event.attributes)].map((kv) => kv.key));
    for (const key of keys) assert.ok(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), `${key} left the process`);
    assert.equal(post!.raw.includes("Where is order"), false, "the question does not reach the collector");
    assert.ok(spans.every((span) => [0, 1, 2].includes(span.status.code)));
  } finally {
    await collector.close();
  }
});

test("the output script prints the answer and the request the collector received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    [
      "answer: Order A-1042 has shipped.",
      "spans exported: 6, failed posts: 0",
      "collector: 1 POST /v1/traces",
      "content-type: application/json",
      "authorization: Bearer collector-token",
      "resource: service.name=order-desk, service.version=0.0.1, telemetry.sdk.name=omega",
      "spans: 6, 5 of them children of invoke_agent order-desk",
      "ids: 32-hex-digit trace ids, 16-hex-digit span ids",
      "kinds: 2 client (model calls), 4 internal",
      "times: nanoseconds as decimal strings"
    ]
  );
});
