import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE FIRST BACKEND, RE-PROVED THROUGH THE SHARED KIT. The original evidence lives in
 * `docs/programs/memory-eval/probes/first-backend/` as five hand-built probes; this file is the
 * same bar as one `runMemoryStoreConformance` call, so pgvector is held to the identical suite the
 * Qdrant and Chroma drivers run — one bar, three backends, no per-backend drift in what "conforms"
 * means. Reachability-gated like its twins: skipped visibly when no server answers, never green.
 *
 *   docker run -d --name omega-integrations-pgvector -e POSTGRES_PASSWORD=omega \
 *     -e POSTGRES_DB=omega_memory -p 55433:5432 pgvector/pgvector:pg16
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-pgvector.docker.test.ts
 *
 * Override the transport with OMEGA_TEST_PGVECTOR_PSQL (space-separated argv), e.g.
 * `psql -h 127.0.0.1 -p 55433 -U postgres -d omega_memory`.
 */

const execFileAsync = promisify(execFile);

const PSQL_ARGV = (process.env.OMEGA_TEST_PGVECTOR_PSQL ?? "docker exec -i omega-integrations-pgvector psql -U postgres -d omega_memory").split(/\s+/);
const PSQL_COMMAND = PSQL_ARGV[0]!;
const PSQL_ARGS = PSQL_ARGV.slice(1);

async function sql(statement: string): Promise<string> {
  const { stdout } = await execFileAsync(
    PSQL_COMMAND,
    [...PSQL_ARGS, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement],
    { maxBuffer: 64 * 1024 * 1024, timeout: 15_000 }
  );
  return stdout.trim();
}

async function reachable(): Promise<boolean> {
  try {
    return (await sql("SELECT 1;")) === "1";
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!live)("PgVectorMemoryStore conformance (real server)", () => {
  it("meets the full bar through the shared kit: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "pgvector",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${counter}`;
          await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
          const store = await PgVectorMemoryStore.open({
            ...legs,
            vectorDimensions: 32,
            tablePrefix: prefix,
            // 120s, not the bridge's 30s default: a docker-exec psql under another suite's load
            // blew the default once (two trees' suites racing the same daemon), and a conformance
            // FAIL must mean nonconformance, not contention.
            psql: { command: PSQL_COMMAND, commandArgs: PSQL_ARGS, timeoutMs: 120_000 }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier the original probe ran as its F3 arm: one component of one
        // persisted float8 vector, nudged from OUTSIDE the store.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const quoted = `'${recordId.split("'").join("''")}'`;
          await sql(`UPDATE ${prefix}_vectors SET exact[1] = exact[1] + 1e-9 WHERE id = ${quoted};`);
          return (await sql(`SELECT count(*) FROM ${prefix}_vectors WHERE id = ${quoted};`)) === "1";
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          if (prefix !== undefined) {
            await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
          }
          await (store as PgVectorMemoryStore).close();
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
  }, 240_000);
});

describe.skipIf(live)("PgVectorMemoryStore conformance (server absent)", () => {
  it.skip(`skipped honestly: no PostgreSQL answered \`${PSQL_ARGV.join(" ")}\` — start one with the docker line in this file's header`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
