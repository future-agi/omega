import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { ChromaMemoryStore } from "./memory-chroma.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Chroma driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the Qdrant twin is, and for the same reason — a skipped suite is
 * an honest report, a fake-passing one counts a backend nobody measured.
 *
 *   docker run -d --name omega-integrations-chroma -p 58000:8000 chromadb/chroma:1.0.15
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-chroma.docker.test.ts
 *
 * Collections are uniquely prefixed per store and deleted in `dispose`.
 */

const CHROMA_URL = process.env.OMEGA_TEST_CHROMA_URL ?? "http://127.0.0.1:58000";
const API = `${CHROMA_URL}/api/v2/tenants/default_tenant/databases/default_database`;

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(`${CHROMA_URL}/api/v2/heartbeat`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

async function collectionId(name: string): Promise<string | undefined> {
  const response = await fetch(`${API}/collections/${name}`);
  if (!response.ok) {
    return undefined;
  }
  const parsed = (await response.json()) as { id?: string };
  return parsed.id;
}

describe.skipIf(!live)("ChromaMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "chroma",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await ChromaMemoryStore.open({
            ...legs,
            collectionPrefix: prefix,
            chroma: { url: CHROMA_URL }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact document by 1e-9 FROM OUTSIDE the
        // store (live-verified: `update` accepts documents alone), so a green base arm is provably
        // reading what Chroma stores.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const vectors = await collectionId(`${prefix}_vectors`);
          if (vectors === undefined) {
            return false;
          }
          const got = (await (
            await fetch(`${API}/collections/${vectors}/get`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ids: [recordId], include: ["documents"] })
            })
          ).json()) as { documents?: (string | null)[] };
          const exact = got.documents?.[0];
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          const update = await fetch(`${API}/collections/${vectors}/update`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ids: [recordId], documents: [JSON.stringify(vector)] })
          });
          return update.ok;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          if (prefix !== undefined) {
            await fetch(`${API}/collections/${prefix}_records`, { method: "DELETE" });
            await fetch(`${API}/collections/${prefix}_vectors`, { method: "DELETE" });
          }
          await (store as ChromaMemoryStore).close();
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
  }, 120_000);

  it("vectors survive a restart: a second store on the same collections re-embeds nothing", async () => {
    const prefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () =>
      ChromaMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        collectionPrefix: prefix,
        chroma: { url: CHROMA_URL }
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
      await fetch(`${API}/collections/${prefix}_records`, { method: "DELETE" });
      await fetch(`${API}/collections/${prefix}_vectors`, { method: "DELETE" });
    }
  }, 60_000);
});

describe.skipIf(live)("ChromaMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${CHROMA_URL} — start one with: docker run -d -p 58000:8000 chromadb/chroma:1.0.15`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
