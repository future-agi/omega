// Property-style invariants for the work queue: random sequences of enqueue, lease, renew, complete, fail,
// defer and expiry run against an independent shadow model (dedupe, lease eligibility, attempts, dead-lettering,
// stale-lease refusals checked after every step), and after every sequence a queue reopened on the same log
// (a JSONL file, and a real PostgreSQL when OMEGA_TEST_POSTGRES_URL names one) must hold exactly the state
// the live queue held. The sequence is seeded, so a failure names the seed that reproduces it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { WorkQueueError, createWorkQueue, createWorkQueuePostgresEventStore, type WorkQueue, type WorkQueueOptions } from "./harness-os/process-queue/index.js";

const PG = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_wq_inv_${process.pid}_${Date.now().toString(36)}`;

function rng(seed: number): () => number {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

type Backing = { open(): Pick<WorkQueueOptions, "filePath" | "eventStore">; cleanup(): void };

function fileBacking(): Backing {
  const dir = mkdtempSync(join(tmpdir(), "omega-wq-inv-"));
  const filePath = join(dir, "queue.jsonl");
  return { open: () => ({ filePath }), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function pgBacking(table: string): Backing {
  return { open: () => ({ eventStore: createWorkQueuePostgresEventStore({ connectionString: PG, schema: SCHEMA, table, psqlCommand: PSQL }) }), cleanup: () => {} };
}

type Shadow = { state: string; attempts: number; tenant: string; key: string; leaseId?: string; expires?: number; notBefore?: number };
const MAX_ATTEMPTS = 2;
const VISIBILITY = 5_000;

function drive(seed: number, backing: Backing): void {
  const next = rng(seed);
  let now = 1_000;
  let n = 0;
  const open = (): WorkQueue => createWorkQueue({ ...backing.open(), now: () => now, leaseVisibilityMs: VISIBILITY, mintItemId: () => `i${seed}-${++n}`, mintLeaseId: () => `l${seed}-${++n}` });
  const queue = open();
  // An independent shadow model: it applies the documented rules to its own table and never reads the queue's state.
  const shadow = new Map<string, Shadow>();
  const leases: string[] = [];
  const sweep = (): void => {
    for (const s of shadow.values()) {
      if (s.state === "leased" && now > s.expires!) {
        s.attempts += 1;
        s.state = s.attempts > MAX_ATTEMPTS ? "dead" : "queued";
        delete s.leaseId; delete s.expires;
      }
    }
  };
  const holder = (tenant: string, key: string): boolean => [...shadow.values()].some((s) => s.tenant === tenant && s.key === key && ["queued", "leased", "done"].includes(s.state));
  const holding = (leaseId: string): Shadow | undefined => [...shadow.values()].find((s) => s.state === "leased" && s.leaseId === leaseId);
  const settle = (id: string, op: () => unknown, apply: (s: Shadow) => void): void => {
    const live = holding(id);
    const valid = live !== undefined && now <= live.expires!;
    if (valid) { op(); apply(live); delete live.leaseId; delete live.expires; } else expect(op).toThrow(WorkQueueError);
  };
  for (let step = 0; step < 60; step++) {
    now += 1 + Math.floor(next() * 2_000);
    const roll = next();
    const t = { now };
    if (roll < 0.3) {
      const key = `k${Math.floor(next() * 12)}`;
      const tenant = `t${Math.floor(next() * 2)}`;
      const expectDeduped = holder(tenant, key);
      const result = queue.enqueue({ idempotencyKey: key, kind: "job", tenantId: tenant, payload: { step }, maxAttempts: MAX_ATTEMPTS }, t);
      expect(result.deduped, `seed ${seed} step ${step}: dedupe`).toBe(expectDeduped);
      if (!result.deduped) shadow.set(result.item.id, { state: "queued", attempts: 0, tenant, key });
    } else if (roll < 0.5) {
      sweep();
      const lease = queue.lease(`w${Math.floor(next() * 3)}`, t);
      const eligible = [...shadow.entries()].filter(([, s]) => s.state === "queued" && (s.notBefore ?? 0) <= now);
      if (lease === undefined) expect(eligible, `seed ${seed} step ${step}: nothing leasable`).toEqual([]);
      else {
        const s = shadow.get(lease.item.id)!;
        expect(eligible.map(([id]) => id), `seed ${seed} step ${step}: leased an ineligible item`).toContain(lease.item.id);
        s.state = "leased"; s.leaseId = lease.leaseId; s.expires = now + VISIBILITY; delete s.notBefore;
        leases.push(lease.leaseId);
      }
    } else if (leases.length > 0) {
      const id = leases[Math.floor(next() * leases.length)]!;
      if (roll < 0.62) settle(id, () => queue.complete(id, t), (s) => { s.state = "done"; });
      else if (roll < 0.74) settle(id, () => queue.fail(id, "boom", { ...t, retryInMs: 500 }), (s) => {
        s.attempts += 1;
        if (s.attempts > MAX_ATTEMPTS) s.state = "dead"; else { s.state = "queued"; s.notBefore = now + 500; }
      });
      else if (roll < 0.82) settle(id, () => queue.defer(id, "later", { ...t, retryInMs: 700 }), (s) => { s.state = "queued"; s.notBefore = now + 700; });
      else if (roll < 0.9) {
        const live = holding(id);
        if (live !== undefined && now <= live.expires!) { queue.renewLease(id, t); live.expires = Math.max(live.expires!, now + VISIBILITY); }
        else expect(() => queue.renewLease(id, t)).toThrow(WorkQueueError);
      } else { sweep(); queue.expireLeases(t); }
    }
    // The queue and the shadow must agree on every item after every step.
    const items = queue.list();
    expect(items.length, `seed ${seed} step ${step}: item count`).toBe(shadow.size);
    for (const item of items) {
      const s = shadow.get(item.id)!;
      expect({ state: item.state, attempts: item.attempts }, `seed ${seed} step ${step}: ${item.id}`).toEqual({ state: s.state, attempts: s.attempts });
      if (item.state === "leased") expect(item.leaseId).toBe(s.leaseId);
    }
  }
  const before = queue.list();
  const events = queue.listEvents().length;
  queue.close?.();
  const reopened = open();
  expect(reopened.list(), `seed ${seed}`).toEqual(before);
  expect(reopened.listEvents()).toHaveLength(events);
  reopened.close?.();
  backing.cleanup();
}

describe("Postgres queue store DDL", () => {
  const indexNames = (table: string): string[] => {
    const sql: string[] = [];
    createWorkQueuePostgresEventStore({ schema: "s", table, client: { query: (q) => { sql.push(q); return []; } } });
    return [...sql.join("\n").matchAll(/CREATE INDEX IF NOT EXISTS (\S+) ON/g)].map((m) => m[1]!);
  };
  it("names secondary indexes per table, so a second queue table in one schema keeps its indexes", () => {
    const a = indexNames("qa");
    const b = indexNames("qb");
    expect(a.length).toBeGreaterThanOrEqual(9);
    expect(b).toHaveLength(a.length);
    expect(a.filter((name) => b.includes(name))).toEqual([]);
    expect(new Set(a).size).toBe(a.length);
    for (const name of [...a, ...indexNames("x".repeat(60))]) expect(name.replace(/"/g, "").length).toBeLessThanOrEqual(63);
  });
});

describe("work-queue invariants over random operation sequences", () => {
  it("a JSONL queue reopened after random operations holds exactly the live state", () => {
    for (let seed = 1; seed <= 40; seed++) drive(seed, fileBacking());
  }, 60_000);

  describe.skipIf(PG.length === 0)("on a real PostgreSQL", () => {
    afterAll(() => {
      execFileSync(PSQL, ["--no-psqlrc", "--dbname", PG, "--command", `DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`]);
    });
    it("a PostgreSQL queue reopened after random operations holds exactly the live state", () => {
      for (let seed = 1; seed <= 3; seed++) drive(seed, pgBacking(`inv_${seed}`));
      // Every table in the shared schema must carry its own secondary indexes, not just the primary key.
      const counts = execFileSync(PSQL, ["--no-psqlrc", "--dbname", PG, "--tuples-only", "--no-align", "--command",
        `SELECT tablename, count(*) FROM pg_indexes WHERE schemaname = '${SCHEMA}' GROUP BY tablename ORDER BY tablename`]).toString().trim().split("\n");
      expect(counts.map((row) => row.split("|")[0])).toEqual(["inv_1", "inv_2", "inv_3"]);
      for (const row of counts) expect(Number(row.split("|")[1])).toBeGreaterThanOrEqual(10);
    }, 180_000);
  });
});
