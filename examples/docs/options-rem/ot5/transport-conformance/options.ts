// ConformanceOptions: which scenarios runTransportConformance runs, the factories that build the
// transports it drives, and how many frames its burst scenarios send.
import {
  LoopbackRealtimeTransport,
  createFaultInjectingWire,
  runTransportConformance,
  type ConformanceReport,
  type WiredTransportPair
} from "@omega/core";

const makeTransport = () => new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
const makeWiredPair = (): WiredTransportPair => {
  const wire = createFaultInjectingWire();
  return {
    local: new LoopbackRealtimeTransport(wire.localChannel),
    remote: new LoopbackRealtimeTransport(wire.remoteChannel),
    fault: wire.controls
  };
};

export async function main() {
  const runs: Record<string, ConformanceReport> = {
    "all ten": await runTransportConformance(makeTransport(), {
      makeWiredPair, // (1)
      makeTransport
    }),
    "three, burst 32": await runTransportConformance(makeTransport(), {
      scenarios: ["ordered_delivery", "backpressure", "negotiate_before_send"], // (2)
      makeWiredPair,
      makeTransport,
      burst: 32 // (3)
    }),
    "no wire": await runTransportConformance(makeTransport(), { makeTransport }), // (4)
    "no factories": await runTransportConformance(makeTransport()) // (5)
  };
  for (const [label, report] of Object.entries(runs)) {
    const { passed, failed, skipped } = report.counts;
    const counts = `${passed} pass, ${failed} fail, ${skipped} skipped`;
    console.log(`${label.padEnd(16)} passed ${report.passed}: ${counts}`);
  }
  const ordered = runs["three, burst 32"]!.scenarios.find((s) => s.scenario === "ordered_delivery");
  console.log(`ordered_delivery with burst 32: ${ordered?.evidence[0]?.detail}`);
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
