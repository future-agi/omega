// Realtime readiness, smallest example: hold a transport to the ten conformance scenarios over a
// wire that drops, reorders, duplicates and corrupts frames. The WebSocket transport passes; a
// transport that re-encodes frames and forgets their sequence numbers fails four scenarios.
import {
  WebSocketRealtimeTransport,
  createFaultInjectingWire,
  runTransportConformance,
  type OmegaRealtimeTransport,
  type RealtimeDuplexChannel,
  type WebSocketLike
} from "@omega/core";

const asSocket = (channel: RealtimeDuplexChannel): WebSocketLike => ({ // (1)
  send: (data) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    void channel.send(bytes);
  },
  addEventListener: (_type, listener) => channel.onMessage((data) => listener({ data })),
  close: () => channel.close?.()
});

const forgetful = (inner: OmegaRealtimeTransport): OmegaRealtimeTransport => ({ // (2)
  kind: inner.kind,
  negotiate: (offer) => inner.negotiate(offer),
  send: ({ data, final }) => inner.send({ data, ...(final !== undefined ? { final } : {}) }),
  onReceive: (handler) => inner.onReceive(handler),
  interrupt: () => inner.interrupt(),
  close: () => inner.close(),
  stats: () => inner.stats()
});

export async function main() {
  const builds = {
    websocket: (socket: WebSocketLike) => new WebSocketRealtimeTransport(socket),
    forgetful: (socket: WebSocketLike) => forgetful(new WebSocketRealtimeTransport(socket))
  };
  const reports = [];
  for (const [name, build] of Object.entries(builds)) {
    const fresh = () => build(asSocket(createFaultInjectingWire().localChannel));
    const report = await runTransportConformance(fresh(), {
      makeWiredPair: () => { // (3)
        const wire = createFaultInjectingWire();
        return {
          local: build(asSocket(wire.localChannel)),
          remote: build(asSocket(wire.remoteChannel)),
          fault: wire.controls
        };
      },
      makeTransport: fresh // (4)
    });
    const { passed, failed, skipped } = report.counts;
    const verdict = report.passed ? "passed" : "failed";
    console.log(`${name}: ${verdict} (${passed} pass, ${failed} fail, ${skipped} skipped)`);
    for (const scenario of report.scenarios.filter((s) => s.outcome === "fail")) {
      console.log(`  ${scenario.scenario}: ${scenario.evidence.find((e) => !e.ok)?.check}`);
    }
    reports.push(report);
  }
  return reports;
}

if (process.argv[1] === import.meta.filename) await main();
