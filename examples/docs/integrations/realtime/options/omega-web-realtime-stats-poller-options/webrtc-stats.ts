// A stats poller that reads a browser peer connection's getStats() report.
import {
  createOmegaWebRealtimeStatsPoller,
  type OmegaWebRealtimeStatsLike
} from "@omega/realtime-web-provider";

export interface PeerConnectionLike {
  getStats(): Promise<{ values(): Iterable<OmegaWebRealtimeStatsLike> }>;
}

export function webrtcStats(connection: PeerConnectionLike) {
  return createOmegaWebRealtimeStatsPoller({
    id: "webrtc", // (1)
    peer: { identity: "visitor-7" }, // (2)
    provider: "browser-desk", // (3)
    trackId: "mic", // (4)
    metadata: { browser: "chrome" },
    sample: async () => { // (5)
      const report = await connection.getStats();
      return [...report.values()].filter((stats) => stats.type === "remote-inbound-rtp");
    }
  });
}
