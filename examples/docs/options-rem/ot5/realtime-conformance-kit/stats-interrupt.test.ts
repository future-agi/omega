// `stats` sets how many samples the transport-stats poll must return (1 by default), `interrupt` the
// reason of the test interrupt and the sinks it must reach, and `false` skips either gate, which
// makes the result a warning.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as output } from "./stats-interrupt-output.ts";
import { quietRoom } from "./room.ts";
import { main } from "./stats-interrupt.ts";

test("stats and interrupt options decide their two gates", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { runs } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "defaults      stats passed (2 of 1); interrupt passed; result unverified",
    "twoSamples    stats passed (2 of 2); interrupt passed; result unverified",
    "threeSamples  stats failed (2 of 3); interrupt failed, missing recorder; result failed",
    "skipped       stats skipped (- of -); interrupt skipped; result unverified",
    "reasons the player heard: realtime-conformance, barge-in drill, realtime-conformance"
  ]);
  // The room declares every capability and these runs pass no probe, so no result is ready.
  assert.equal(runs.twoSamples.ready, false);
  assert.equal(runs.twoSamples.report.gates.find((gate) => gate.id === "capability_probe:interruptionSignals")?.status, "passed", "the interrupt is its own evidence");
  assert.equal(runs.skipped.ready, false, "a skipped gate is never ready");
  assert.deepEqual(runs.threeSamples.report.interrupt?.propagatedSinkIds, ["player"]);
  assert.equal(runs.skipped.report.stats, undefined, "stats: false polls nothing");
});

test("with no poller or sink in the binding the gates are skipped, unless one is required", async () => {
  const { runOmegaRealtimeProviderConformanceKit } = await import("@omega/realtime-adapter");
  const { createOmegaRoomRealtimeProvider } = await import("@omega/realtime-room-provider");
  const { createRealtimeRoomDataChannelAdapter } = await import("@omega/core");
  const provider = createOmegaRoomRealtimeProvider({ id: "bare-room" });
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
  const binding = provider.createBinding({ adapter: createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller"], agent }) });
  const gate = async (options: object, id: string) => (await runOmegaRealtimeProviderConformanceKit({
    provider: provider.adapter, binding, ...options
  })).report.gates.find((item) => item.id === id)?.status;
  assert.equal(await gate({ stats: { minSamples: 5 } }, "transport_stats"), "skipped");
  assert.equal(await gate({ stats: { minSamples: 5 }, requiredStatsPollers: 1 }, "transport_stats"), "failed");
  assert.equal(await gate({ interrupt: { expectedSinkIds: ["player"] } }, "interrupt_propagation"), "skipped");
  assert.equal(await gate({ requiredInterruptSinks: 1 }, "interrupt_propagation"), "failed");
});

test("a sink with no id is called but not counted, so the interrupt gate fails", async () => {
  const { runOmegaRealtimeProviderConformanceKit } = await import("@omega/realtime-adapter");
  const { createOmegaRoomRealtimeProvider } = await import("@omega/realtime-room-provider");
  const { createRealtimeRoomDataChannelAdapter } = await import("@omega/core");
  const provider = createOmegaRoomRealtimeProvider({ id: "anonymous-sink" });
  let called = 0;
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" };
  const binding = provider.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ room: quietRoom(), allowedParticipantIdentities: ["caller"], agent }),
    interruptControllers: [{ interrupt: () => { called += 1; } }]
  });
  const result = await runOmegaRealtimeProviderConformanceKit({ provider: provider.adapter, binding, stats: false });
  assert.equal(called, 1);
  assert.equal(result.report.gates.find((gate) => gate.id === "interrupt_propagation")?.status, "failed");
});

test("the example's main runs on its own room", async () => {
  const { runs } = await main(quietRoom());
  assert.equal(runs.defaults.status, "unverified");
});
