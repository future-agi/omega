import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { WeaviateMemoryStore, weaviateObjectId } from "./memory-weaviate.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Weaviate driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the other drivers' twins are, and for the same reason — a skipped
 * suite is an honest report, a fake-passing one counts a backend nobody measured.
 *
 *   docker run -d --name omega-integrations-weaviate -p 58080:8080 --tmpfs /var/lib/weaviate \
 *     -e AUTHENTICATION_ANONYMOUS_ACCESS_ENABLED=true -e PERSISTENCE_DATA_PATH=/var/lib/weaviate \
 *     -e DEFAULT_VECTORIZER_MODULE=none -e CLUSTER_HOSTNAME=node1 -e RAFT_JOIN=node1 \
 *     -e RAFT_BOOTSTRAP_EXPECT=1 semitechnologies/weaviate:1.27.1
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-weaviate.docker.test.ts
 *
 * Two daemon-config notes, each paid for on a live macOS/colima host: the tmpfs mount sidesteps
 * an LSM memtable stall this suite measured on the VM's overlay filesystem (reads waited 13s on a
 * lock the log itself flagged), and the RAFT single-node envs stop the schema layer holding
 * elections between requests. Classes are uniquely prefixed per store and deleted in `dispose`.
 */

const WEAVIATE_URL = process.env.OMEGA_TEST_WEAVIATE_URL ?? "http://127.0.0.1:58080";

async function reachable(): Promise<boolean> {
  try {
    // 5s, not the other suites' 1.5s: a live Weaviate behind a colima port forward answered its
    // readiness probe in ~3s on a FRESH connection (measured), and "skipped" must mean absent,
    // not merely slow. A reachability probe is not a measurement; the kit's own arms are.
    const response = await fetch(`${WEAVIATE_URL}/v1/.well-known/ready`, { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!live)("WeaviateMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "weaviate",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `Conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await WeaviateMemoryStore.open({
            ...legs,
            classPrefix: prefix,
            weaviate: { url: WEAVIATE_URL }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact text property by 1e-9 FROM OUTSIDE
        // the store (raw fetch; batch upsert, since PUT refuses id replacement), so a green base
        // arm is provably reading what Weaviate stores.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const className = `${prefix}Vectors`;
          const objectId = weaviateObjectId(`${EMBEDDER.id}\u0000${recordId}`);
          const got = await fetch(`${WEAVIATE_URL}/v1/objects/${className}/${objectId}?include=vector`);
          if (!got.ok) {
            return false;
          }
          const object = (await got.json()) as { properties?: { exact?: string; recordId?: string; embedderId?: string }; vector?: number[] };
          const exact = object.properties?.exact;
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          const update = await fetch(`${WEAVIATE_URL}/v1/batch/objects`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              objects: [
                {
                  class: className,
                  id: objectId,
                  ...(object.vector !== undefined ? { vector: object.vector } : {}),
                  properties: { ...object.properties, exact: JSON.stringify(vector) }
                }
              ]
            })
          });
          return update.ok;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as WeaviateMemoryStore).close();
          if (prefix !== undefined) {
            await fetch(`${WEAVIATE_URL}/v1/schema/${prefix}Records`, { method: "DELETE" });
            await fetch(`${WEAVIATE_URL}/v1/schema/${prefix}Vectors`, { method: "DELETE" });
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
  }, 300_000);

  it("vectors survive a restart: a second store on the same classes re-embeds nothing", async () => {
    const prefix = `ConformanceRestart_${process.pid}_${Date.now()}`;
    const open = () =>
      WeaviateMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        classPrefix: prefix,
        weaviate: { url: WEAVIATE_URL }
      });
    const first = await open();
    try {
      await first.put({ scope: "agent", agentId: "restart", content: "durable vector proof", tags: [], importance: 0.5 });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      try {
        expect(await second.indexVectors()).toBe(0);
        const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "restart", limit: 5 };
        expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
      await fetch(`${WEAVIATE_URL}/v1/schema/${prefix}Records`, { method: "DELETE" });
      await fetch(`${WEAVIATE_URL}/v1/schema/${prefix}Vectors`, { method: "DELETE" });
    }
  }, 120_000);
});

describe.skipIf(live)("WeaviateMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${WEAVIATE_URL} — start one with the docker run in this file's header`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
