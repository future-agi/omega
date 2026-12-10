// A scheduled rest cycle: when the schedule is due it snapshots the store, plans and writes a
// receipt, and it never applies anything. The receipt store remembers when it last ran.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryRestCyclePressureFromBundle,
  FileMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  runMemoryConsolidationCycle
} from "@omega/memory";

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-cycles-"))) {
  const memory = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  for (const content of ["Refunds need a receipt.", "Refunds need a receipt."]) {
    await memory.put({ ...scope, kind: "semantic", content, tags: [], importance: 0.6 });
  }
  const receiptStore = new FileMemoryConsolidationReceiptStore(join(dir, "receipts.json")); // (1)
  const schedule = { memory, receiptStore, scheduleId: "nightly" }; // (2)

  const first = await runMemoryConsolidationCycle(schedule); // (3)
  const second = await runMemoryConsolidationCycle(schedule);
  const forced = await runMemoryConsolidationCycle({ ...schedule, force: true });
  for (const run of [first, second, forced]) {
    console.log(`${run.dueState.reason}: ${run.status}`);
  }

  const pressure = createMemoryRestCyclePressureFromBundle(await memory.exportSnapshot()); // (4)
  console.log(`pressure: ${pressure.status}; next: ${pressure.recommendedNextActions[0]}`);
  return { first, second, forced, pressure, saved: (await receiptStore.list()).length };
}

if (process.argv[1] === import.meta.filename) await main();
