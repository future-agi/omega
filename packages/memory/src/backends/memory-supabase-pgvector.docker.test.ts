import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createPsqlBridge } from "./memory-pgvector-client.js";
import type { PgVectorMemoryStore } from "./memory-pgvector.js";
import { openSupabasePgVectorStore, resolveSupabaseConnectionString } from "./memory-supabase-pgvector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE SUPABASE ROW'S EVIDENCE: the full conformance kit against a REAL `supabase/postgres` daemon
 * — Supabase's own Postgres distribution, the server both supabase-local and hosted projects run —
 * driven end-to-end through `openSupabasePgVectorStore`, so the resolver's URL and the unmodified
 * pgvector driver are what the daemon actually answers. Reachability-gated like its twins: skipped
 * visibly when nothing answers, never green.
 *
 *   docker run -d --name omega-integrations-supabase -e POSTGRES_PASSWORD=omega \
 *     --memory 384m --memory-swap 384m supabase/postgres:17.6.1.160
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-supabase-pgvector.docker.test.ts
 *
 * The suite reaches the daemon through `docker exec -i <container> psql <resolved-url>` — override
 * the exec prefix with OMEGA_TEST_SUPABASE_EXEC (space-separated argv ending at `psql`) and the
 * target with OMEGA_TEST_SUPABASE_URL (any libpq URL, e.g. supabase-local's
 * `postgresql://postgres:postgres@127.0.0.1:54322/postgres` with `psql` as the exec prefix).
 *
 * TWO GATES, so the row cannot be bought dishonestly:
 *  1. reachability — `SELECT 1` answers;
 *  2. identity — the server must HOLD the `supabase_admin` role. A plain Postgres answering the
 *     same port is a different product and is skipped BY NAME, never counted as the Supabase cell.
 *
 * What stays ASSUMED after a green run here, stated rather than implied: hosted TLS termination,
 * Supavisor pooler behavior and the hosted extension allowlist. The hosted smoke below buys those
 * back when OMEGA_TEST_SUPABASE_DB_URL and a host `psql` exist, and skips naming both otherwise.
 */

const execFileAsync = promisify(execFile);

const EXEC = (process.env.OMEGA_TEST_SUPABASE_EXEC ?? "docker exec -i omega-integrations-supabase psql").split(/\s+/);
const TARGET =
  process.env.OMEGA_TEST_SUPABASE_URL !== undefined
    ? { connectionString: process.env.OMEGA_TEST_SUPABASE_URL }
    : // The BUILDER form on purpose: the resolved URL is what psql-in-the-container dials, so the
      // resolver output is daemon-proven (TCP + password auth), not merely well-formed.
      { host: "127.0.0.1", port: 5432, password: "omega" };
const URL_RESOLVED = resolveSupabaseConnectionString(TARGET);

async function sql(statement: string): Promise<string> {
  const { stdout } = await execFileAsync(
    EXEC[0]!,
    [...EXEC.slice(1), URL_RESOLVED, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", statement],
    { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }
  );
  return stdout.trim();
}

async function probe(statement: string): Promise<string | undefined> {
  try {
    return await sql(statement);
  } catch {
    return undefined;
  }
}

const live = (await probe("SELECT 1;")) === "1";
const isSupabase = live && (await probe("SELECT count(*) FROM pg_roles WHERE rolname = 'supabase_admin';")) === "1";

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!isSupabase)("SupabasePgVector conformance (real supabase/postgres)", () => {
  it("meets the full bar through the shared kit: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "supabase-pgvector",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `supa_conformance_${process.pid}_${counter}`;
          await sql(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
          const store = await openSupabasePgVectorStore({
            ...legs,
            vectorDimensions: 32,
            tablePrefix: prefix,
            supabase: TARGET,
            // 120s, the lesson pgvector's suite already paid for: a docker-exec psql under another
            // suite's load blew a 30s default once, and a conformance FAIL must mean
            // nonconformance, not contention.
            psql: { command: EXEC[0]!, commandArgs: EXEC.slice(1), timeoutMs: 120_000 }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier, out of band: one component of one persisted float8 vector,
        // nudged through raw SQL the store never sees.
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
    // 900s, the per-TEST twin of the per-query lesson above: the kit issues hundreds of
    // docker-exec psql round-trips, and at host load ~47 (ten sibling lanes) a 300s cap timed
    // out mid-kit once. A conformance FAIL must mean nonconformance, not contention.
  }, 900_000);
});

describe.skipIf(live)("SupabasePgVector conformance (server absent)", () => {
  it.skip(`skipped honestly: nothing answered \`${EXEC.join(" ")} <url>\` — start a daemon with the docker line in this file's header`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});

describe.skipIf(!live || isSupabase)("SupabasePgVector conformance (a server answered but it is NOT supabase/postgres)", () => {
  it.skip("skipped honestly: the target has no `supabase_admin` role, so it is a plain Postgres — that cell belongs to the pgvector row, not this one", () => {
    /* Identity-gated on purpose: a green kit against any Postgres must not buy the Supabase row. */
  });
});

/* ------------------------------------------------------------- hosted smoke */

const HOSTED_URL = process.env.OMEGA_TEST_SUPABASE_DB_URL;
async function hostPsqlPresent(): Promise<boolean> {
  try {
    await execFileAsync("psql", ["--version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}
const hostedReady = HOSTED_URL !== undefined && (await hostPsqlPresent());

describe.skipIf(!hostedReady)("SupabasePgVector hosted smoke (real supabase.com project)", () => {
  it("round-trips a record and a persisted vector over TLS through the dashboard connection string", async () => {
    const prefix = `supa_smoke_${process.pid}`;
    const store = await openSupabasePgVectorStore({
      supabase: { connectionString: HOSTED_URL! },
      tablePrefix: prefix,
      vectorDimensions: 8,
      embedder: createForgeEmbedder(8),
      lexical: null,
      psql: { timeoutMs: 60_000 }
    });
    const raw = createPsqlBridge({ connectionString: resolveSupabaseConnectionString({ connectionString: HOSTED_URL! }) });
    try {
      const saved = await store.put({ scope: "agent", agentId: "smoke", content: "hosted supabase smoke record", tags: [], importance: 0.5 });
      expect(await store.indexVectors()).toBe(1);
      const results = await store.search({ text: "hosted supabase smoke", scopes: ["agent"], agentId: "smoke", limit: 5 });
      expect(results.some((result) => result.record.id === saved.id)).toBe(true);
    } finally {
      await raw.query(`DROP TABLE IF EXISTS ${prefix}_records, ${prefix}_vectors CASCADE;`);
      await store.close();
    }
  }, 180_000);
});

describe.skipIf(hostedReady)("SupabasePgVector hosted smoke (unavailable)", () => {
  it.skip(`skipped honestly: needs BOTH OMEGA_TEST_SUPABASE_DB_URL (${HOSTED_URL === undefined ? "unset" : "set"}) and a host psql binary (${HOSTED_URL === undefined ? "unchecked" : "absent"}) — hosted TLS/pooler behavior stays ASSUMED until this runs`, () => {
    /* Skips visibly, naming which precondition is missing, per the measured-reachability lesson. */
  });
});
