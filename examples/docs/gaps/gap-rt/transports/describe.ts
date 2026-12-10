// Transports: what each transport kind declares about itself. `describeRealtimeTransport`
// returns the descriptor a session records and a conformance kit checks.
import { describeRealtimeTransport, type OmegaRealtimeTransportKind } from "@omega/core";

export async function main() {
  const kinds: OmegaRealtimeTransportKind[] = [
    "loopback", "websocket", "webrtc", "sip", "pstn", "custom"
  ];
  const rows = kinds.map((kind) => {
    const d = describeRealtimeTransport(kind);
    const has = (flag: keyof typeof d.capabilities) => (d.capabilities[flag] ? flag : undefined);
    const media = [has("audio"), has("video"), has("text"), has("data")].filter(Boolean).join("+");
    return { kind, protocol: d.protocols.join(","), runtimes: d.runtimes.join(","), media };
  });
  for (const row of rows) {
    const { kind, protocol, media, runtimes } = row;
    console.log(`${kind.padEnd(10)} ${protocol.padEnd(13)} ${media.padEnd(22)} ${runtimes}`);
  }
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
