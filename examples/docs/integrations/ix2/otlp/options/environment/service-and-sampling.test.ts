// OTEL_SERVICE_NAME and the overrides argument set the resource; OTEL_TRACES_SAMPLER_ARG keeps whole
// traces by ratio, and an out-of-range value falls back to 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandIn } from "../../../stand-in.ts";
import { main } from "./service-and-sampling.ts";
import { main as output } from "./service-and-sampling-output.ts";

test("the sampler ratio decides per trace, and the labels reach the resource", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const collector = await output();
  // 10 + 5 + 0 + 10 traces, one POST each.
  assert.equal(collector.requests.length, 25);
  for (const request of collector.requests) {
    const spans = request.body.resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.length, 1, "a sampled trace arrives whole");
  }
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "every trace          10 of 10 runs exported, 0 events dropped",
    "ratio 0.5            5 of 10 runs exported, 10 events dropped",
    "ratio 0              0 of 10 runs exported, 20 events dropped",
    "ratio 1.5 (invalid)  10 of 10 runs exported, 0 events dropped",
    "resource: service.name=order-desk, service.version=2.3.0, telemetry.sdk.name=omega"
  ]);
});

test("the same sampler decision is made for every event of a trace", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startStandIn();
  try {
    await main(collector.url);
    const ids = collector.requests.map((request) => request.body.resourceSpans[0].scopeSpans[0].spans[0].traceId);
    assert.equal(new Set(ids).size, 10, "at ratio 0.5 the same five of the ten traces are kept as at ratio 1");
  } finally {
    await collector.close();
  }
});
