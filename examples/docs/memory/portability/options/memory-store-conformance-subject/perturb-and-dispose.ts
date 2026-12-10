// perturbStoredVector and dispose: the two optional members of a conformance subject. A subject that
// declines to perturb its stored vector gets a skipped arm, and a skipped arm fails the verdict.
// dispose runs once for every store the kit created.
import { createForgeEmbedder } from "@omega/core";
import {
  InMemoryMemoryStore,
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryStore,
  type MemoryStoreConformanceSubject
} from "@omega/memory";

export async function main() {
  const created = new Set<MemoryStore>();
  const disposed: MemoryStore[] = [];
  const subject: MemoryStoreConformanceSubject = {
    name: "in-memory, declines to perturb",
    legs: "none", // (1)
    async create(legs, bundle) {
      const store = new InMemoryMemoryStore(legs);
      await seedMemoryStoreExact(store, bundle);
      created.add(store);
      return store;
    },
    perturbStoredVector: async () => false, // (2)
    dispose: (store) => void disposed.push(store) // (3)
  };
  const { perturbStoredVector: _declines, ...withoutPerturb } = subject;

  const legs = { embedder: createForgeEmbedder(32) }; // (4)
  const declined = await runMemoryStoreConformance(subject, legs);
  const plain = await runMemoryStoreConformance(withoutPerturb, legs);
  const arm = declined.arms.find((entry) => entry.arm === "F-stored-perturb");
  return {
    declined: { verdict: declined.verdict, arm, reasons: declined.reasons },
    plain: { verdict: plain.verdict, arms: plain.arms.map((entry) => entry.arm) },
    created: created.size,
    disposed: disposed.length,
    disposedEachOnce: new Set(disposed).size === disposed.length && disposed.every((s) => created.has(s))
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
