import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeTransportStatsSnapshot } from "@omega/core";
import {
  createOmegaWebRealtimeBinding,
  createOmegaWebRealtimeStatsPoller,
  type OmegaWebRealtimeStatsLike,
  type OmegaWebRealtimeStatsPollerOptions
} from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

function reader(options: OmegaWebRealtimeStatsPollerOptions) {
  const adapter = createRealtimeRoomDataChannelAdapter({
    room: new FakeRoom(),
    allowAnyParticipant: true,
    agent: { id: "stats-test", name: "Stats test", instructions: "Synthetic stats only.", model: "none" }
  });
  const poller = createOmegaWebRealtimeStatsPoller(options);
  return {
    adapter,
    poller,
    async sample(): Promise<readonly RealtimeTransportStatsSnapshot[]> {
      const snapshots = await poller.sample({ adapter, session: adapter.bridge.session });
      expect(Array.isArray(snapshots)).toBe(true);
      return snapshots as readonly RealtimeTransportStatsSnapshot[];
    }
  };
}

function sequence(...samples: OmegaWebRealtimeStatsLike[]) {
  return reader({ sample: () => samples.shift() });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe("W4-P8 WebRTC counter-delta bitrate", () => {
  it("omits bitrate until a previous timestamped sample exists", async () => {
    const stats = sequence({ id: "outbound-1", timestamp: 1000, bytesSent: 125000 });
    const first = await stats.sample();
    expect(first[0]).toMatchObject({ id: "outbound-1", timestampMs: 1000 });
    expect(first[0]).not.toHaveProperty("bitrateKbps");
  });

  it("reports constant throughput and then zero when cumulative bytes stop increasing", async () => {
    const stats = sequence(
      { id: "outbound-1", timestamp: 1000, bytesSent: 125000 },
      { id: "outbound-1", timestamp: 2000, bytesSent: 250000 },
      { id: "outbound-1", timestamp: 3000, bytesSent: 250000 }
    );
    await stats.sample();
    expect((await stats.sample())[0]?.bitrateKbps).toBe(1000);
    expect((await stats.sample())[0]?.bitrateKbps).toBe(0);
  });

  it("uses milliseconds and sums sent and received deltas for unequal intervals", async () => {
    const stats = sequence(
      { id: "pair", timestamp: 1000, bytesSent: 100000, bytesReceived: 200000 },
      { id: "pair", timestamp: 1250, bytesSent: 125000, bytesReceived: 237500 },
      { id: "pair", timestamp: 3250, bytesSent: 325000, bytesReceived: 537500 }
    );
    await stats.sample();
    expect((await stats.sample())[0]?.bitrateKbps).toBe(2000);
    expect((await stats.sample())[0]?.bitrateKbps).toBe(2000);
  });

  it("matches stable stats IDs rather than array positions and starts new IDs without a rate", async () => {
    const reports: OmegaWebRealtimeStatsLike[][] = [
      [
        { id: "outbound", timestamp: 1000, bytesSent: 125000 },
        { id: "inbound", timestamp: 1000, bytesReceived: 500000 }
      ],
      [
        { id: "inbound", timestamp: 2000, bytesReceived: 750000 },
        { id: "new-track", timestamp: 2000, bytesSent: 900000 },
        { id: "outbound", timestamp: 2000, bytesSent: 250000 }
      ]
    ];
    const stats = reader({ sample: () => reports.shift() });
    await stats.sample();
    const second = await stats.sample();
    expect(second.map((snapshot) => [snapshot.id, snapshot.bitrateKbps])).toEqual([
      ["inbound", 2000], ["new-track", undefined], ["outbound", 1000]
    ]);
    expect(second[1]).not.toHaveProperty("bitrateKbps");
  });

  it("keeps the same stats ID isolated between poller instances", async () => {
    const first = sequence(
      { id: "outbound", timestamp: 1000, bytesSent: 125000 },
      { id: "outbound", timestamp: 2000, bytesSent: 250000 }
    );
    const second = sequence(
      { id: "outbound", timestamp: 1000, bytesSent: 1000000 },
      { id: "outbound", timestamp: 2000, bytesSent: 1250000 }
    );
    await first.sample();
    expect((await second.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await first.sample())[0]?.bitrateKbps).toBe(1000);
    expect((await second.sample())[0]?.bitrateKbps).toBe(2000);
  });

  it.each(["bytesSent", "bytesReceived"] as const)("rebaselines a reset %s even when the combined total grows", async (counter) => {
    const other = counter === "bytesSent" ? "bytesReceived" : "bytesSent";
    const stats = sequence(
      { id: "pair", timestamp: 1000, bytesSent: 100000, bytesReceived: 100000 },
      { id: "pair", timestamp: 2000, [counter]: 1000, [other]: 300000 },
      { id: "pair", timestamp: 2500, [counter]: 13500, [other]: 318750 }
    );
    await stats.sample();
    expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await stats.sample())[0]?.bitrateKbps).toBe(500);
  });

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "omits an invalid timestamp (%s) and waits for a fresh valid interval",
    async (timestamp) => {
      const stats = sequence(
        { id: "outbound", timestamp: 1000, bytesSent: 125000 },
        { id: "outbound", ...(timestamp !== undefined ? { timestamp } : {}), bytesSent: 250000 },
        { id: "outbound", timestamp: 3000, bytesSent: 375000 },
        { id: "outbound", timestamp: 4000, bytesSent: 500000 }
      );
      await stats.sample();
      expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
      expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
      expect((await stats.sample())[0]?.bitrateKbps).toBe(1000);
    }
  );

  it("omits duplicate and older timestamps without replacing the latest baseline", async () => {
    const stats = sequence(
      { id: "outbound", timestamp: 1000, bytesSent: 125000 },
      { id: "outbound", timestamp: 1000, bytesSent: 200000 },
      { id: "outbound", timestamp: 500, bytesSent: 50000 },
      { id: "outbound", timestamp: 2000, bytesSent: 250000 }
    );
    await stats.sample();
    expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await stats.sample())[0]?.bitrateKbps).toBe(1000);
  });

  const invalidCounters: { label: string; counters: OmegaWebRealtimeStatsLike }[] = [
    { label: "missing counters", counters: {} },
    { label: "negative counter", counters: { bytesSent: -1 } },
    { label: "NaN counter", counters: { bytesSent: Number.NaN } },
    { label: "infinite counter", counters: { bytesSent: Number.POSITIVE_INFINITY } },
    { label: "replaced direction", counters: { bytesReceived: 250000 } },
    { label: "added direction", counters: { bytesSent: 250000, bytesReceived: 1000000 } }
  ];
  it.each(invalidCounters)("omits $label rather than manufacturing a delta", async ({ counters }) => {
    const stats = sequence(
      { id: "outbound", timestamp: 1000, bytesSent: 125000 },
      { id: "outbound", timestamp: 2000, ...counters },
      { id: "outbound", timestamp: 3000, bytesSent: 375000 },
      { id: "outbound", timestamp: 4000, bytesSent: 500000 }
    );
    await stats.sample();
    expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await stats.sample())[0]).not.toHaveProperty("bitrateKbps");
    expect((await stats.sample())[0]?.bitrateKbps).toBe(1000);
  });

  it("does not treat an anonymous report's array position as a stable counter identity", async () => {
    const stats = sequence(
      { timestamp: 1000, bytesSent: 125000 },
      { timestamp: 2000, bytesSent: 250000 }
    );
    await stats.sample();
    const second = await stats.sample();
    expect(second[0]?.id).toBe("web_stats_1");
    expect(second[0]).not.toHaveProperty("bitrateKbps");
  });

  it("copies the baseline when a sampler reuses a mutable report object", async () => {
    const report = { id: "outbound", timestamp: 1000, bytesSent: 125000 };
    const stats = reader({ sample: () => report });
    await stats.sample();
    report.timestamp = 2000;
    report.bytesSent = 250000;
    expect((await stats.sample())[0]?.bitrateKbps).toBe(1000);
  });

  it("does not rewind the baseline when an older overlapping sample resolves last", async () => {
    const older = deferred<OmegaWebRealtimeStatsLike>();
    const newer = deferred<OmegaWebRealtimeStatsLike>();
    const next = deferred<OmegaWebRealtimeStatsLike>();
    const pending = [older.promise, newer.promise, next.promise];
    const stats = reader({ sample: () => pending.shift() });
    const olderRead = stats.sample();
    const newerRead = stats.sample();
    newer.resolve({ id: "outbound", timestamp: 2000, bytesSent: 400000 });
    expect((await newerRead)[0]).not.toHaveProperty("bitrateKbps");
    older.resolve({ id: "outbound", timestamp: 1000, bytesSent: 125000 });
    expect((await olderRead)[0]).not.toHaveProperty("bitrateKbps");
    const nextRead = stats.sample();
    next.resolve({ id: "outbound", timestamp: 3000, bytesSent: 500000 });
    expect((await nextRead)[0]?.bitrateKbps).toBe(800);
  });

  it("records interval rates in binding events while preserving other stats fields", async () => {
    const reports: OmegaWebRealtimeStatsLike[] = [
      { id: "pair", timestamp: 1000, bytesSent: 125000 },
      {
        id: "pair", type: "candidate-pair", timestamp: 2000, bytesSent: 250000,
        roundTripTime: 0.042, jitter: 0.004, packetsLost: 1, packetsReceived: 99,
        audioLevel: 0.3, framesPerSecond: 30
      },
      { id: "pair", timestamp: 3000, bytesSent: 250000 }
    ];
    const stats = reader({
      id: "web-stats", provider: "synthetic-provider", peer: { identity: "listener" },
      trackId: "microphone", sample: () => reports.shift()
    });
    const binding = createOmegaWebRealtimeBinding({}, {
      adapter: stats.adapter, statsPollers: [stats.poller], autoStartMedia: false
    });
    try {
      await binding.pollTransportStats();
      const second = await binding.pollTransportStats();
      expect(second[0]).toMatchObject({
        pollerId: "web-stats", sampleCount: 1, skipped: false,
        event: { data: { transportStats: [{
          id: "pair", provider: "synthetic-provider", participantIdentity: "listener",
          trackId: "microphone", timestampMs: 2000, bitrateKbps: 1000,
          latencyMs: 42, jitterMs: 4, packetLoss: 0.01, audioLevel: 0.3, framesPerSecond: 30
        }] } }
      });
      expect((await binding.pollTransportStats())[0]).toMatchObject({
        event: { data: { transportStats: [{ id: "pair", bitrateKbps: 0 }] } }
      });
    } finally {
      binding.stop();
    }
  });
});
