// How the web poller maps WebRTC statistics onto transport-stats snapshots.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaWebRealtimeProvider } from "@omega/realtime-web-provider";
import { FakeRoom } from "../../fake-room.ts";
import { webrtcStats } from "./webrtc-stats.ts";

const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };
const report = new Map([
  ["RI1", { id: "RI1", type: "remote-inbound-rtp", timestamp: 1_758_700_000_000, roundTripTime: 0.042, jitter: 0.0031, packetsLost: 2, packetsReceived: 98, bytesSent: 12_000, bytesReceived: 3_000, audioLevel: 0.4 }],
  ["T1", { id: "T1", type: "transport", bytesSent: 1 }]
]);

test("seconds become milliseconds, packets become a loss ratio, and a first sample has no bitrate", async () => {
  const adapter = createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent });
  const binding = createOmegaWebRealtimeProvider().createBinding({
    adapter,
    statsPollers: [webrtcStats({ getStats: async () => report })]
  });
  const [poll] = await binding.pollTransportStats();
  assert.equal(poll?.event?.data.source, "webrtc", "the source is the id");
  const [snapshot] = poll?.event?.data.transportStats as Record<string, unknown>[];
  assert.deepEqual(
    [snapshot?.id, snapshot?.provider, snapshot?.participantIdentity, snapshot?.trackId, snapshot?.timestampMs],
    ["RI1", "browser-desk", "visitor-7", "mic", 1_758_700_000_000]
  );
  assert.deepEqual([snapshot?.latencyMs, snapshot?.jitterMs, snapshot?.packetLoss], [42, 3, 0.02]);
  assert.equal(snapshot?.bitrateKbps, undefined, "a bitrate needs a previous sample of the same stat");
  assert.equal(snapshot?.audioLevel, 0.4);
  const metadata = snapshot?.metadata as Record<string, unknown>;
  assert.equal(metadata.browser, "chrome");
  assert.deepEqual(metadata.webProvider, { trackId: "mic" }, "through a binding, the poller's webProvider key replaces the snapshot's");
});

test("sampled directly, each snapshot keeps the raw type and counters under metadata.webProvider", async () => {
  const [snapshot] = (await webrtcStats({ getStats: async () => report }).sample({} as never)) as Record<string, unknown>[];
  assert.deepEqual((snapshot?.metadata as Record<string, unknown>).webProvider, {
    type: "remote-inbound-rtp", packetsLost: 2, packetsReceived: 98, bytesSent: 12_000, bytesReceived: 3_000
  });
});

test("without trackId, provider or an id on the stats, the defaults fill in", async () => {
  const { createOmegaWebRealtimeStatsPoller } = await import("@omega/realtime-web-provider");
  const poller = createOmegaWebRealtimeStatsPoller({ sample: () => ({ trackIdentifier: "track-a", jitter: 0.01 }) });
  assert.equal(poller.source, "web-realtime-stats");
  const [snapshot] = (await poller.sample({} as never)) as Record<string, unknown>[];
  assert.deepEqual([snapshot?.id, snapshot?.provider, snapshot?.trackId, snapshot?.jitterMs], ["web_stats_1", "omega-web-provider", "track-a", 10]);
  assert.equal("packetLoss" in (snapshot ?? {}), false, "no packet counts, no loss ratio");
});

test("a second sample of the same stat gets bitrateKbps: the bytes added, times 8, over the milliseconds between them", async () => {
  const { createOmegaWebRealtimeStatsPoller } = await import("@omega/realtime-web-provider");
  const samples = [
    { id: "RI1", timestamp: 1_758_700_000_000, bytesSent: 12_000, bytesReceived: 3_000 },
    { id: "RI1", timestamp: 1_758_700_002_000, bytesSent: 32_000, bytesReceived: 8_000 }
  ];
  const poller = createOmegaWebRealtimeStatsPoller({ sample: () => samples.shift() });
  const [first] = (await poller.sample({} as never)) as Record<string, unknown>[];
  const [second] = (await poller.sample({} as never)) as Record<string, unknown>[];
  assert.equal(first?.bitrateKbps, undefined, "nothing to measure from yet");
  assert.equal(second?.bitrateKbps, 100, "(20000 + 5000) bytes * 8 over 2000 ms");
});
