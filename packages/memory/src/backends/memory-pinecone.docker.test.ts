import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { PineconeMemoryStore, createPineconeFetchClient, pineconeVectorId } from "./memory-pinecone.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * The conformance kit against PINECONE LOCAL, Pinecone's own emulator image, in Docker: a real
 * process serving Pinecone's REST data plane, reached through the store's real fetch client. It is
 * stronger evidence than the in-process fake (`memory-pinecone.test.ts`), because the request and
 * response shapes are the vendor's, and weaker than the real service: the emulator is immediately
 * consistent, so serverless eventual consistency, the 40 KB metadata cap and billing are NOT proven
 * here. `memory-pinecone.live.test.ts` is the real-service smoke.
 *
 *   docker run -d --name omega-pinecone-local -m 1g -p 5081:5081 -e PORT=5081 -e INDEX_TYPE=serverless \
 *     -e DIMENSION=32 -e METRIC=cosine ghcr.io/pinecone-io/pinecone-index:latest
 *   OMEGA_TEST_PINECONE_LOCAL_HOST=http://127.0.0.1:5081 \
 *     pnpm --filter @omega/memory exec vitest run src/backends/memory-pinecone.docker.test.ts
 *
 * Runs only when OMEGA_TEST_PINECONE_LOCAL_HOST names an emulator whose index has dimension 32 (the
 * kit's embedder width); otherwise the suite skips by name. Each store writes under its own
 * namespace prefix and empties its two namespaces when the kit disposes of it.
 */

const HOST = process.env.OMEGA_TEST_PINECONE_LOCAL_HOST;
const pinecone = { host: HOST ?? "", apiKey: "pclocal" }; // Pinecone Local accepts any key.
const EMBEDDER = createForgeEmbedder(32);

async function emulatorDimension(): Promise<number | undefined> {
  if (HOST === undefined) {
    return undefined;
  }
  try {
    const stats = (await Promise.race([
      createPineconeFetchClient(pinecone).request("POST", "/describe_index_stats", {}),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 10_000))
    ])) as { dimension?: unknown };
    return typeof stats.dimension === "number" ? stats.dimension : undefined;
  } catch {
    return undefined;
  }
}

const dimension = await emulatorDimension();
const live = dimension === 32;

async function emptyNamespaces(prefix: string): Promise<void> {
  const client = createPineconeFetchClient(pinecone);
  for (const namespace of [`${prefix}_records`, `${prefix}_vectors`]) {
    await client.request("POST", "/vectors/delete", { namespace, deleteAll: true }).catch(() => undefined);
  }
}

describe.skipIf(!live)("PineconeMemoryStore conformance (Pinecone Local emulator)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const raw = createPineconeFetchClient(pinecone);
    const report = await runMemoryStoreConformance(
      {
        name: "pinecone-local",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const namespacePrefix = `kit_${process.pid}_${Date.now()}_${counter}`;
          const store = await PineconeMemoryStore.open({ ...legs, namespacePrefix, pinecone });
          prefixes.set(store, namespacePrefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 from outside the store,
        // through its own request, so a green base arm is shown to read what the emulator stores.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const namespace = `${prefix}_vectors`;
          const vectorId = pineconeVectorId(EMBEDDER.id ?? "unknown", recordId);
          const params = new URLSearchParams({ namespace });
          params.append("ids", vectorId);
          const got = (await raw.request("GET", `/vectors/fetch?${params.toString()}`)) as {
            vectors?: Record<string, { values: number[]; metadata?: Record<string, unknown> }>;
          };
          const stored = got.vectors?.[vectorId];
          if (stored === undefined || typeof stored.metadata?.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(stored.metadata.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await raw.request("POST", "/vectors/upsert", {
            namespace,
            vectors: [{ id: vectorId, values: stored.values, metadata: { ...stored.metadata, exact: JSON.stringify(vector) } }]
          });
          return true;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as PineconeMemoryStore).close();
          if (prefix !== undefined) {
            await emptyNamespaces(prefix);
          }
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.arms.find((arm) => arm.arm === "base")?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      const arm = report.arms.find((candidate) => candidate.arm === falsifier);
      expect(arm?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 600_000);

  it("ann mode lets the emulator pick the candidates and still finds the record", async () => {
    const namespacePrefix = `ann_${process.pid}_${Date.now()}`;
    const store = await PineconeMemoryStore.open({ embedder: EMBEDDER, retrievalMode: "ann", namespacePrefix, pinecone });
    try {
      await store.put({ scope: "agent", agentId: "ann", content: "the staging database restarts at 02:00", tags: [], importance: 0.5 });
      await store.put({ scope: "agent", agentId: "ann", content: "espresso machines get descaled in March", tags: [], importance: 0.5 });
      expect(await store.indexVectors()).toBe(2);
      const hits = await store.search({ text: "when does staging restart", scopes: ["agent"], agentId: "ann", limit: 1 });
      expect(hits[0]?.record.content).toBe("the staging database restarts at 02:00");
    } finally {
      await store.close();
      await emptyNamespaces(namespacePrefix);
    }
  }, 120_000);
});

// Declared only when the emulator is absent, so a passing live run does not also list a skip that reads
// like a failure.
if (!live) {
  describe("PineconeMemoryStore conformance (Pinecone Local absent)", () => {
    it.skip(`skipped honestly: no Pinecone Local index of dimension 32 at OMEGA_TEST_PINECONE_LOCAL_HOST (${HOST ?? "unset"}, dimension ${dimension ?? "unknown"})`, () => {});
  });
}
