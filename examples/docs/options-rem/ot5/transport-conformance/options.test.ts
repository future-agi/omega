// scenarios limits the run (the rest are skipped, "not selected"), makeWiredPair enables the eight
// wire scenarios and makeTransport the two state-machine ones, burst sets the frames a burst sends,
// and a report with every scenario skipped still says passed. The transport passed first is only
// named in the report: the factories build the transports the kit drives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopbackRealtimeTransport, createFaultInjectingWire, runTransportConformance } from "@omega/core";
import { main } from "./options.ts";

test("conformance options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "all ten          passed true: 10 pass, 0 fail, 0 skipped",
    "three, burst 32  passed true: 3 pass, 0 fail, 7 skipped",
    "no wire          passed true: 2 pass, 0 fail, 8 skipped",
    "no factories     passed true: 0 pass, 0 fail, 10 skipped",
    "ordered_delivery with burst 32: received 32/32"
  ]);
  const skippedWhy = (label: string, scenario: string) =>
    runs[label]!.scenarios.find((s) => s.scenario === scenario)?.summary;
  assert.match(skippedWhy("three, burst 32", "happy_round_trip") ?? "", /not selected/);
  assert.match(skippedWhy("no wire", "ordered_delivery") ?? "", /no makeWiredPair factory provided/);
  assert.deepEqual(runs["no wire"]!.scenarios.filter((s) => s.outcome === "pass").map((s) => s.scenario),
    ["reconnect_storm", "negotiate_before_send"]);
  assert.equal(runs["all ten"]!.scenarios.find((s) => s.scenario === "ordered_delivery")?.evidence[0]?.detail,
    "received 8/8", "burst defaults to 8");
  const backpressure = runs["three, burst 32"]!.scenarios.find((s) => s.scenario === "backpressure");
  assert.match(backpressure?.evidence[0]?.detail ?? "", /sent=32 ceiling=128/);
});

test("the first argument is only named in the report", async () => {
  const broken = { kind: "websocket" } as unknown as LoopbackRealtimeTransport;
  const makeTransport = () => new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
  const report = await runTransportConformance(broken, { makeTransport });
  assert.equal(report.transportKind, "websocket");
  assert.equal(report.passed, true);
});
