// Hold a store to the conformance bar: byte-identical results to the reference store, falsifiers
// that must go red, and a cross-tenant sweep whose canary must fire.
import { createForgeEmbedder } from "@omega/core";
import {
  InMemoryMemoryStore,
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryStoreConformanceSubject
} from "@omega/memory";

export const subject: MemoryStoreConformanceSubject = {
  name: "in-memory",
  legs: "options", // (1)
  async create(legs, bundle) {
    const store = new InMemoryMemoryStore(legs); // (2)
    await seedMemoryStoreExact(store, bundle);
    return store;
  }
};

export async function main() {
  const embedder = createForgeEmbedder(32); // (3)
  const report = await runMemoryStoreConformance(subject, { embedder, graph: true, lexical: true });
  console.log(`${report.subject}: ${report.verdict} (${report.legsMode})`);
  for (const arm of report.arms) console.log(`  arm ${arm.arm}: ${arm.expected}, ok=${arm.ok}`);
  for (const world of report.worlds) console.log(`  world ${world.world}: leaks=${world.leaks}`);
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
