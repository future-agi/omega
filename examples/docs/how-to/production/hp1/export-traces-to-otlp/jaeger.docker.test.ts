// Export traces to OTLP, in Docker: the page's three variables pointed at a real Jaeger, the page's
// order desk run on a real model, then the trace read back through Jaeger's query API.
//
//   docker run -d --name omega-lc-howto-jaeger -m 512m -p 127.0.0.1:62418:4318 -p 127.0.0.1:62786:16686 jaegertracing/jaeger:2.11.0
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/production/hp1/export-traces-to-otlp/jaeger.docker.test.ts
//   docker rm -f omega-lc-howto-jaeger
//
// OMEGA_TEST_JAEGER_OTLP and OMEGA_TEST_JAEGER_QUERY override the two URLs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeDefaultTraceEgress, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { orderDesk } from "./export-traces.ts";

const OTLP = process.env.OMEGA_TEST_JAEGER_OTLP ?? "http://127.0.0.1:62418";
const QUERY = process.env.OMEGA_TEST_JAEGER_QUERY ?? "http://127.0.0.1:62786";
const live = liveModel();
const jaegerUp = live.skip === undefined && (await fetch(`${QUERY}/api/services`).then((r) => r.ok, () => false));
const skip = live.skip ?? (jaegerUp ? undefined : `no Jaeger query API at ${QUERY}: start the container in this file's header`);

test("one run on a real model arrives in Jaeger as one trace under the service name", { skip }, async () => {
  const service = `order-desk-${Date.now()}`;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = OTLP;
  process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer test-token";
  process.env.OTEL_SERVICE_NAME = service;
  const result = await runAgent({ ...orderDesk, model: live.id! }, "Where is order A-1042?", { providers: [live.provider!] });
  await closeDefaultTraceEgress();
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${liveText(result.content)}`);
  let spans: string[] = [];
  for (let i = 0; i < 40 && spans.length === 0; i += 1) {
    const body = (await (await fetch(`${QUERY}/api/traces?service=${service}&limit=5`)).json()) as { data: { spans: { operationName: string }[] }[] };
    spans = body.data.flatMap((trace) => trace.spans.map((span) => span.operationName));
    if (spans.length === 0) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  liveLog(`Jaeger, service ${service}: ${spans.sort().join(", ")}`);
  assert.ok(spans.includes("invoke_agent order-desk"));
  assert.ok(spans.includes(`chat ${live.id}`));
  assert.ok(spans.includes("execute_tool lookup_order"));
});
