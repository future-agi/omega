// A realtime transport is held to the transport conformance kit: protocol and fault scenarios run
// over a wire the kit controls, so a transport that hides a fault fails the scenario for it.
import {
  LoopbackRealtimeTransport,
  createFaultInjectingWire,
  runTransportConformance,
  type ConformanceOptions,
  type OmegaRealtimeMediaFrame,
  type OmegaRealtimeTransport
} from "@omega/core";

type Channel = ReturnType<typeof createFaultInjectingWire>["localChannel"];
const channel = () => createFaultInjectingWire().localChannel;

function kitOptions(build: (channel: Channel) => OmegaRealtimeTransport): ConformanceOptions {
  return {
    makeWiredPair: () => { // (1)
      const wire = createFaultInjectingWire();
      const local = build(wire.localChannel);
      return { local, remote: build(wire.remoteChannel), fault: wire.controls };
    },
    makeTransport: () => build(channel()) // (2)
  };
}

// A broken driver: it swallows the error a send before negotiate should raise.
class SilentTransport extends LoopbackRealtimeTransport {
  override send(frame: OmegaRealtimeMediaFrame) {
    try {
      return super.send(frame);
    } catch {
      return undefined; // (3)
    }
  }
}

export async function main() {
  const loopback = (c: Channel) => new LoopbackRealtimeTransport(c);
  const silent = (c: Channel) => new SilentTransport(c);
  const good = await runTransportConformance(loopback(channel()), kitOptions(loopback));
  const broken = await runTransportConformance(silent(channel()), kitOptions(silent));
  for (const [name, report] of [["loopback", good], ["silent", broken]] as const) {
    const failed = report.scenarios.filter((s) => s.outcome === "fail").map((s) => s.scenario);
    const { passed, total } = report.counts;
    console.log(`${name}: ${report.passed ? "PASS" : "FAIL"} ${passed}/${total}` + // (4)
      (failed.length > 0 ? `, failed: ${failed.join(", ")}` : ""));
  }
  return { good, broken };
}

if (process.argv[1] === import.meta.filename) await main();
