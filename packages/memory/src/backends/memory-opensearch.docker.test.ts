import { describe, expect, it } from "vitest";

import { elasticVectorDocId } from "./memory-elastic.js";
import { OpenSearchMemoryStore } from "./memory-opensearch.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the OpenSearch driver: the conformance kit against a REAL OpenSearch
 * daemon. This is the measurement the Elasticsearch suite's header explicitly declined to claim
 * ("expected is not measured, so OpenSearch is NOT counted") — this file is where it gets measured.
 *
 * Docker is the usual way:
 *
 *   docker run -d --name omega-integrations-opensearch -p 59201:9200 --memory 1500m \
 *     -e discovery.type=single-node -e DISABLE_SECURITY_PLUGIN=true \
 *     -e OPENSEARCH_JAVA_OPTS="-Xms1g -Xmx1g" opensearchproject/opensearch:2.19.0
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-opensearch.docker.test.ts
 *
 * (Security disabled on purpose: the kit needs plain HTTP, and 2.12+ images refuse to boot with
 * security ON unless `OPENSEARCH_INITIAL_ADMIN_PASSWORD` is set. HTTP Basic, with the plugin on, has
 * its own live test: `examples/docs/integrations/memory/m06/options/open-search-store-options/connection.test.ts`.)
 *
 * The counted 2026-08-08 run could NOT use Docker, for the same measured reason the Elasticsearch
 * lane's counted run could not: this host's Linux VM had ~65 MB available across 33 containers with
 * no swap, and a second 1 GB JVM there would have driven a GLOBAL OOM into other lanes' live
 * daemons. It ran instead against the OPENSEARCH-PUBLISHED darwin-arm64 min tarball
 * (`opensearch-min-2.19.0-SNAPSHOT-darwin-arm64-latest.tar.gz` from artifacts.opensearch.org —
 * OpenSearch publishes NO macOS release artifact, snapshot builds only, and the min distribution
 * bundles no JDK and no plugins) on the host itself, under a Temurin 21 JDK extracted beside it
 * (nothing installed system-wide), `http.port: 59201`, `discovery.type: single-node`. Either daemon
 * answers this suite; the URL is the only thing that changes. A row citing this file must carry the
 * exact server version the first test read — a SNAPSHOT build is a disclosure, not a footnote.
 */

const OPENSEARCH_URL = process.env.OMEGA_TEST_OPENSEARCH_URL ?? "http://127.0.0.1:59201";

async function reachable(): Promise<boolean> {
  try {
    // 5s, matching the Elasticsearch/Weaviate probes and for the same measured reason: a JVM search
    // server behind a fresh connection can take seconds to answer, and "skipped" must mean absent,
    // not slow. A COLD first boot takes far longer (~25s measured); that is a setup wait, not a
    // probe, and it deliberately does not live here.
    const response = await fetch(`${OPENSEARCH_URL}/_cluster/health`, { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

async function deleteIndices(prefix: string): Promise<void> {
  for (const suffix of ["_records", "_vectors"]) {
    await fetch(`${OPENSEARCH_URL}/${prefix}${suffix}`, { method: "DELETE" }).catch(() => undefined);
  }
}

describe.skipIf(!live)("OpenSearchMemoryStore conformance (real daemon)", () => {
  it("is talking to OPENSEARCH, not to Elasticsearch — the claim this file makes rests on which server answered", async () => {
    const root = (await (await fetch(`${OPENSEARCH_URL}/`)).json()) as { version?: { distribution?: string; number?: string } };
    expect(root.version?.distribution).toBe("opensearch");
    // The counted run's disclosure line comes from here.
    expect(typeof root.version?.number).toBe("string");
  });

  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "opensearch",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await OpenSearchMemoryStore.open({ ...legs, indexPrefix: prefix, opensearch: { url: OPENSEARCH_URL } });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 FROM OUTSIDE the
        // store (raw fetch, a plain `_doc` upsert), so a green base arm is provably reading what
        // OpenSearch stores rather than a shadow this process kept.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const docId = encodeURIComponent(elasticVectorDocId(EMBEDDER.id ?? "unknown", recordId));
          const got = await fetch(`${OPENSEARCH_URL}/${prefix}_vectors/_doc/${docId}`);
          if (!got.ok) {
            return false;
          }
          const source = ((await got.json()) as { _source?: { exact?: string; recordId?: string; embedderId?: string } })._source;
          if (typeof source?.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(source.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          const update = await fetch(`${OPENSEARCH_URL}/${prefix}_vectors/_doc/${docId}?refresh=true`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...source, exact: JSON.stringify(vector) })
          });
          return update.ok;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as OpenSearchMemoryStore).close();
          if (prefix !== undefined) {
            await deleteIndices(prefix);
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

  it("round-trips an exact float64 vector as a string the server cannot renumber", async () => {
    const prefix = `conformance_bytes_${process.pid}_${Date.now()}`;
    const store = await OpenSearchMemoryStore.open({
      embedder: EMBEDDER,
      lexical: null,
      indexPrefix: prefix,
      opensearch: { url: OPENSEARCH_URL }
    });
    try {
      const exact = JSON.stringify([0.12345678901234568, 1e-9, -0, 3]);
      await fetch(`${OPENSEARCH_URL}/${prefix}_vectors/_doc/probe?refresh=true`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ recordId: "probe", embedderId: EMBEDDER.id, exact })
      });
      const got = await (await fetch(`${OPENSEARCH_URL}/${prefix}_vectors/_doc/probe`)).json();
      expect((got as { _source?: { exact?: string } })._source?.exact).toBe(exact);
    } finally {
      await store.close();
      await deleteIndices(prefix);
    }
  }, 60_000);

  it("vectors survive a restart: a second store on the same indices re-embeds nothing", async () => {
    const prefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () =>
      OpenSearchMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, indexPrefix: prefix, opensearch: { url: OPENSEARCH_URL } });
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
      await deleteIndices(prefix);
    }
  }, 120_000);
});

describe.skipIf(live)("OpenSearchMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${OPENSEARCH_URL} — start one with the docker run in this file's header`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
