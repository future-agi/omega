import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { CassandraMemoryStore, createCassandraCqlClient, type CassandraCqlClient } from "./memory-cassandra.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Cassandra driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the pgvector/Qdrant/Chroma/Redis twins are, and for the same
 * reason — a skipped suite is an honest report, a fake-passing one counts a backend nobody
 * measured. Any reachable CQL daemon counts; two ways to start one:
 *
 *   docker run -d --name omega-integrations-cassandra -p 59042:9042 cassandra:5
 *   # or, when the docker VM has no 1.5 GiB to spare (a C*5 JVM was OOM-killed twice at boot on a
 *   # 6 GiB VM already 4.6 GiB full — measured 2026-08-08), the tranche2 native-daemon precedent:
 *   brew install cassandra && edit native_transport_port to 59042 && cassandra -R
 *
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-cassandra.docker.test.ts
 *
 * The reachability probe is this driver's OWN client asking `system.local` for `release_version` —
 * the valkey lesson: the row must be about a server that PROVED its identity, and an answer to a
 * v4 STARTUP + that SELECT is a CQL server by construction. 5s probe, not 1.5s: a JVM server
 * answers a fresh connection in seconds, and "skipped" must mean absent, not merely slow.
 */

const CASSANDRA_HOST = process.env.OMEGA_TEST_CASSANDRA_HOST ?? "127.0.0.1";
const CASSANDRA_PORT = Number(process.env.OMEGA_TEST_CASSANDRA_PORT ?? "59042");

async function reachable(): Promise<boolean> {
  const probe = createCassandraCqlClient({ host: CASSANDRA_HOST, port: CASSANDRA_PORT });
  try {
    const result = await Promise.race([
      probe.execute("SELECT release_version FROM system.local"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000))
    ]);
    return result.kind === "rows" && typeof result.rows[0]?.[0] === "string" && result.rows[0][0].length > 0;
  } catch {
    return false;
  } finally {
    await probe.close?.();
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);
const KEYSPACE = "omega_memory";

/** Run statements on a SECOND raw connection — dispose and the stored-vector falsifier must not
 * depend on the driver under test. */
async function raw<T>(work: (client: CassandraCqlClient) => Promise<T>): Promise<T> {
  const client = createCassandraCqlClient({ host: CASSANDRA_HOST, port: CASSANDRA_PORT });
  try {
    return await work(client);
  } finally {
    await client.close?.();
  }
}

/** Delete every row under a prefix. The composite partition key on the vectors table makes the
 * space enumeration mandatory — see the driver's module header. */
async function dropPrefix(prefix: string): Promise<void> {
  await raw(async (client) => {
    const spaces = await client.execute(`SELECT space FROM ${KEYSPACE}.omega_spaces WHERE prefix = ?`, [prefix]);
    for (const [space] of spaces.kind === "rows" ? spaces.rows : []) {
      if (typeof space === "string") {
        await client.execute(`DELETE FROM ${KEYSPACE}.omega_vectors WHERE prefix = ? AND space = ?`, [prefix, space]);
      }
    }
    await client.execute(`DELETE FROM ${KEYSPACE}.omega_records WHERE prefix = ?`, [prefix]);
    await client.execute(`DELETE FROM ${KEYSPACE}.omega_spaces WHERE prefix = ?`, [prefix]);
  });
}

describe.skipIf(!live)("CassandraMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "cassandra",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await CassandraMemoryStore.open({
            ...legs,
            keyspace: KEYSPACE,
            keyPrefix: prefix,
            cassandra: { host: CASSANDRA_HOST, port: CASSANDRA_PORT }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (a second raw CQL connection), so a green base arm is provably reading what
        // Cassandra stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          return raw(async (client) => {
            const got = await client.execute(`SELECT vec FROM ${KEYSPACE}.omega_vectors WHERE prefix = ? AND space = ? AND id = ?`, [
              prefix,
              EMBEDDER.id ?? "unknown",
              recordId
            ]);
            const exact = got.kind === "rows" ? got.rows[0]?.[0] : undefined;
            if (typeof exact !== "string") {
              return false;
            }
            const vector = JSON.parse(exact) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            await client.execute(`INSERT INTO ${KEYSPACE}.omega_vectors (prefix, space, id, vec) VALUES (?, ?, ?, ?)`, [
              prefix,
              EMBEDDER.id ?? "unknown",
              recordId,
              JSON.stringify(vector)
            ]);
            return true;
          });
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as CassandraMemoryStore).close();
          if (prefix !== undefined) {
            await dropPrefix(prefix);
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
  }, 180_000);

  it("vectors survive a restart: a second store on the same prefix re-embeds nothing", async () => {
    const prefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () =>
      CassandraMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        keyspace: KEYSPACE,
        keyPrefix: prefix,
        cassandra: { host: CASSANDRA_HOST, port: CASSANDRA_PORT }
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
      await dropPrefix(prefix);
    }
  }, 60_000);
});

describe.skipIf(live)("CassandraMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${CASSANDRA_HOST}:${CASSANDRA_PORT} — start one with: docker run -d -p 59042:9042 cassandra:5`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});

/* ------------------------------------------------------- PasswordAuthenticator */

// A node with `authenticator: PasswordAuthenticator` refuses the unauthenticated probe above, so this
// block has its own gate: both variables set. scripts/memory-live/run-sql-stores.sh turns the
// authenticator on after the suite above, restarts the node and runs this block as `cassandra`.
const AUTH_USER = process.env.OMEGA_TEST_CASSANDRA_USERNAME;
const AUTH_PASSWORD = process.env.OMEGA_TEST_CASSANDRA_PASSWORD;
const authReady = AUTH_USER !== undefined && AUTH_PASSWORD !== undefined;

describe.skipIf(!authReady)("CassandraMemoryStore with PasswordAuthenticator (real daemon)", () => {
  it("logs in with SASL PLAIN, round-trips a record, and refuses a wrong password", async () => {
    const node = { host: CASSANDRA_HOST, port: CASSANDRA_PORT };
    const options = { keyspace: KEYSPACE, keyPrefix: `auth_${process.pid}_${Date.now()}`, lexical: true };
    const store = await CassandraMemoryStore.open({ ...options, cassandra: { ...node, username: AUTH_USER!, password: AUTH_PASSWORD! } });
    try {
      const saved = await store.put({ scope: "agent", agentId: "auth", content: "authenticated write", tags: [], importance: 0.5 });
      const hits = await store.search({ text: "authenticated write", scopes: ["agent"], agentId: "auth", limit: 5 });
      expect(hits.map((hit) => hit.record.id)).toEqual([saved.id]);
      expect(await store.delete(saved.id)).toBe(true);
    } finally {
      await store.close();
    }
    const wrong = { ...node, username: AUTH_USER!, password: `${AUTH_PASSWORD!}-wrong` };
    await expect(CassandraMemoryStore.open({ ...options, cassandra: wrong })).rejects.toThrow();
  }, 60_000);
});

describe.skipIf(authReady)("CassandraMemoryStore with PasswordAuthenticator (not configured)", () => {
  it.skip("skipped honestly: set OMEGA_TEST_CASSANDRA_USERNAME and OMEGA_TEST_CASSANDRA_PASSWORD for a node with PasswordAuthenticator on", () => {
    /* scripts/memory-live/run-sql-stores.sh cassandra sets both after enabling the authenticator. */
  });
});
