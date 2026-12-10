// Realtime readiness: check what a transport declares. `runOmegaRealtimeAdapterConformance`
// gates the descriptor's protocols, runtimes and capabilities, and a binding's media, stats and
// interrupt; each declared capability and protocol needs a probe, or its gate is unverified.
import { describeRealtimeTransport } from "@omega/core";
import { runOmegaRealtimeAdapterConformance } from "@omega/realtime-adapter";

export async function main() {
  const checkedAt = "2026-09-27T12:00:00.000Z";
  const websocket = describeRealtimeTransport("websocket");
  const browserVoice = await runOmegaRealtimeAdapterConformance({
    descriptor: websocket,
    requiredProtocols: ["websocket"], // (1)
    requiredRuntimes: ["browser", "server"],
    requiredCapabilities: ["audio", "text", "duplex", "interruptionSignals"],
    checkedAt
  });
  const defaults = await runOmegaRealtimeAdapterConformance({ // (2)
    descriptor: websocket,
    checkedAt
  });
  const reports = { "browser voice": browserVoice, defaults };
  for (const [label, report] of Object.entries(reports)) {
    console.log(`${label}: ${report.status}`);
    for (const gate of report.gates.filter((g) => g.status !== "passed" && g.status !== "unverified")) {
      console.log(`  ${gate.id} ${gate.status}: ${gate.summary}`);
    }
    const unverified = report.gates.filter((g) => g.status === "unverified").map((g) => g.id.replace(/^\w+_probe:/, "")); // (3)
    console.log(`  unverified, no probe: ${unverified.join(", ")}`);
  }
  return { browserVoice, defaults };
}

if (process.argv[1] === import.meta.filename) await main();
