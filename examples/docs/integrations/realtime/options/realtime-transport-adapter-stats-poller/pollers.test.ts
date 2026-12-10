// The poller fields, asserted on the poll results and on the `realtime.transport.stats` events.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaTelephonyStatsPoller } from "@omega/realtime-telephony-provider";
import { FakeRoom } from "../../fake-room.ts";
import { pollOnce } from "./pollers.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

test("each poller records one event under its source; an undefined sample is skipped", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const results = await pollOnce(adapter, () => ({ rttMs: 48, jitterMs: 3 }));
  assert.deepEqual(results.map((r) => [r.pollerId, r.sampleCount, r.skipped]), [["sfu", 1, false], ["idle", 0, true], ["sip", 2, false]]);
  const [sfu, , sip] = results.map((r) => r.event?.data);
  assert.equal(sfu?.source, "sfu-api");
  assert.equal(sip?.source, "sip", "source defaults to the id");
  const metadata = sfu?.metadata as Record<string, unknown>;
  assert.deepEqual([metadata.region, metadata.deployment, metadata.peer], ["eu", "blue", { identity: "caller-ana" }]);
  const [snapshot] = sfu?.transportStats as { latencyMs: number; metadata: Record<string, unknown> }[];
  assert.equal(snapshot?.latencyMs, 48);
  assert.equal(snapshot?.metadata.region, "eu", "the metadata is merged into each snapshot too");
  assert.deepEqual((sip?.metadata as { telephony: unknown }).telephony, { trunkId: "eu-inbound", callId: "call-555" });
  assert.equal(adapter.bridge.session.transportStats.length, 3);
});

test("with neither source nor id, a poller's source is transport; the telephony helper's is telephony-provider-stats", async () => {
  const { createOmegaRoomRealtimeProvider } = await import("@omega/realtime-room-provider");
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const binding = createOmegaRoomRealtimeProvider().createBinding({
    adapter,
    statsPollers: [
      { sample: () => ({ latencyMs: 10 }) },
      createOmegaTelephonyStatsPoller({ sample: () => ({ latencyMs: 20 }) })
    ]
  });
  const results = await binding.pollTransportStats();
  assert.deepEqual(results.map((r) => r.event?.data.source), ["transport", "telephony-provider-stats"]);
  assert.deepEqual(results.map((r) => r.pollerId), [undefined, undefined]);
});
