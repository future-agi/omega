import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { QdrantMemoryStore, qdrantPointId } from "./memory-qdrant.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Qdrant driver: the conformance kit against a REAL daemon.
 *
 * Gated on reachability, not on an env flag someone forgets to set: if nothing answers at
 * `OMEGA_TEST_QDRANT_URL` (default `http://127.0.0.1:56333`) the suite is SKIPPED — visibly, in
 * the reporter, as skipped — never green. A fake-passing Docker test is how "the daemon was down"
 * becomes "the backend conforms" in a report, and this program has already learned that a runner's
 * own leftover container can flip an unrelated suite (`DEPLOYABILITY-2026-08-02.md` §2).
 *
 *   docker run -d --name omega-integrations-qdrant -p 56333:6333 qdrant/qdrant:v1.15.1
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-qdrant.docker.test.ts
 *
 * Collections are uniquely prefixed per store and deleted in `dispose`, so a green run leaves the
 * daemon as it found it.
 */

const QDRANT_URL = process.env.OMEGA_TEST_QDRANT_URL ?? "http://127.0.0.1:56333";

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(`${QDRANT_URL}/collections`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!live)("QdrantMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "qdrant",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await QdrantMemoryStore.open({
            ...legs,
            vectorDimensions: 32,
            collectionPrefix: prefix,
            qdrant: { url: QDRANT_URL }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 FROM OUTSIDE the store, so
        // a green base arm is provably reading what Qdrant stores rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const point = qdrantPointId(recordId);
          const got = (await (
            await fetch(`${QDRANT_URL}/collections/${prefix}_vectors/points`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ids: [point], with_payload: true })
            })
          ).json()) as { result?: { payload?: { exact?: string } }[] };
          const exact = got.result?.[0]?.payload?.exact;
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          const set = await fetch(`${QDRANT_URL}/collections/${prefix}_vectors/points/payload?wait=true`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ points: [point], payload: { exact: JSON.stringify(vector) } })
          });
          return set.ok;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          if (prefix !== undefined) {
            await fetch(`${QDRANT_URL}/collections/${prefix}_records`, { method: "DELETE" });
            await fetch(`${QDRANT_URL}/collections/${prefix}_vectors`, { method: "DELETE" });
          }
          await (store as QdrantMemoryStore).close();
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    const base = report.arms.find((arm) => arm.arm === "base");
    expect(base?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      const arm = report.arms.find((candidate) => candidate.arm === falsifier);
      expect(arm?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 120_000);

  it("vectors survive a restart: a second store on the same collections re-embeds nothing", async () => {
    const prefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () =>
      QdrantMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        vectorDimensions: 32,
        collectionPrefix: prefix,
        qdrant: { url: QDRANT_URL }
      });
    const first = await open();
    try {
      await first.put({ scope: "agent", agentId: "restart", content: "durable vector proof", tags: [], importance: 0.5 });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      expect(await second.indexVectors()).toBe(0);
      const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "restart", limit: 5 };
      expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
    } finally {
      await fetch(`${QDRANT_URL}/collections/${prefix}_records`, { method: "DELETE" });
      await fetch(`${QDRANT_URL}/collections/${prefix}_vectors`, { method: "DELETE" });
    }
  }, 60_000);
});

describe.skipIf(live)("QdrantMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${QDRANT_URL} — start one with: docker run -d -p 56333:6333 qdrant/qdrant:v1.15.1`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
