// Run stats-interrupt.ts and print, for each run, the two gates its options decide.
import { main as example } from "./stats-interrupt.ts";
import { quietRoom } from "./room.ts";

export async function main() {
  const { runs, reasons } = await example(quietRoom());
  for (const [label, result] of Object.entries(runs)) {
    const gate = (id: string) => result.report.gates.find((item) => item.id === id);
    const stats = gate("transport_stats");
    const interrupt = gate("interrupt_propagation");
    const missing = (interrupt?.metadata?.missingSinkIds as string[] | undefined) ?? [];
    console.log(`${label.padEnd(13)} stats ${stats?.status} (${stats?.metadata?.sampleCount ?? "-"}` +
      ` of ${stats?.metadata?.minSamples ?? "-"}); interrupt ${interrupt?.status}` +
      (missing.length > 0 ? `, missing ${missing.join(", ")}` : "") + `; result ${result.status}`);
  }
  console.log(`reasons the player heard: ${reasons.join(", ")}`);
  return { runs, reasons };
}

if (process.argv[1] === import.meta.filename) await main();
