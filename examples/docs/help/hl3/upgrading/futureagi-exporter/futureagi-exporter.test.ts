// The upgrade pair for FutureAgiTraceExporter, which now sends Future AGI's own request. before.ts
// is code written for the earlier exporter that posts to the team's own collector with a bearer
// token; after.ts posts the earlier body itself. A stand-in collector on 127.0.0.1 records both.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after as afterAll, before as beforeAll, test } from "node:test";
import { traceEvent } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const received: Array<{ headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
const collector = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", () => {
    received.push({ headers: request.headers, body: JSON.parse(body) as Record<string, unknown> });
    response.end("{}");
  });
});
let endpoint = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${String((collector.address() as AddressInfo).port)}/v1/traces`;
});
afterAll(() => collector.close());

const events = [
  traceEvent("trace_upgrade", "run_upgrade", "run.started", { agentId: "order-desk" }),
  traceEvent("trace_upgrade", "run_upgrade", "run.finished", {})
];

test("before.ts now sends Future AGI's request: X-Api-Key instead of the bearer token, and OTLP resourceSpans", async () => {
  received.length = 0;
  assert.equal(await before(endpoint, "collector-token", events), 200);
  const [{ headers, body }] = received as [(typeof received)[number]];
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["x-api-key"], "collector-token");
  assert.ok(Array.isArray(body.resourceSpans), "an OTLP export request, not the earlier { resource, scope, spans }");
  assert.equal(body.spans, undefined);
});

test("after.ts sends the earlier request: the bearer token and toOpenTelemetryGenAIExport's body", async () => {
  received.length = 0;
  assert.equal(await after(endpoint, "collector-token", events), 200);
  const [{ headers, body }] = received as [(typeof received)[number]];
  assert.equal(headers.authorization, "Bearer collector-token");
  assert.equal(headers["x-api-key"], undefined);
  assert.equal((body.resource as { attributes: Record<string, unknown> }).attributes["service.name"], "omega");
  assert.ok(Array.isArray(body.spans) && body.spans.length === 1, "one span: the run");
});
