// Durable accepted work and thread admission on the Postgres run store: the SQLite store's cases (store/revision-work.test.ts,
// revision-review-r1-bytes.test.ts, revision-review-r1-thread.test.ts) against two pools on one database schema per case, as
// two replicas share one database, plus the settle, queue and adoption gates. Admission, leases and death proofs are written
// as rows, as the ownership gates commit them. It runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the
// suite is reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { revisionOverlapEnabled } from "../store/revision-work.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const skip = url === undefined || url === "";
const mod: Record<string, unknown> = await import("./postgres-revision-work.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const P = (name: string): ((...args: any[]) => Promise<any>) => {
  const value = mod[name];
  if (typeof value !== "function") throw new Error(`postgres-revision-work does not export ${name}`);
  return value as (...args: unknown[]) => Promise<unknown>;
};

let cases = 0;
const pools: PostgresPool[] = [];
const schemas: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
  for (const schema of schemas.splice(0)) await dropPostgresStudioRunStoreSchema(url!, schema);
});

const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;

/** Two pools on one fresh schema. */
async function pair() {
  const schema = `omega_rev_work_${process.pid}_${String(cases += 1)}`;
  schemas.push(schema);
  const open = async () => {
    const pool = await openPostgresPool(url!, schema, 4);
    pools.push(pool);
    await migratePostgresRunStore(pool, schema);
    return pool;
  };
  return { first: await open(), second: await open() };
}
/** A prepared lease, as a runtime registers at boot. */
async function register(pool: PostgresPool, revision: number, milliseconds = 60_000) {
  await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
    VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + $2, 'prepared')`, [key(revision), milliseconds]);
}
/** The rows an admission election commits: its ledger row, the admission, the old active lease draining and this one active. */
async function activate(pool: PostgresPool, revision: number, generation: number) {
  await transaction(pool, "activate", async (sql) => {
    const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
    await sql("INSERT INTO studio_admission_ledger VALUES ('dep-1', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
    if (current === undefined) await sql("INSERT INTO studio_admission VALUES ('dep-1', $1, $2)", [generation + 1, key(revision)]);
    else await sql("UPDATE studio_admission SET generation = $1, identity = $2 WHERE deployment_id = 'dep-1'", [generation + 1, key(revision)]);
    await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-1' AND phase = 'active'");
    await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
  });
}
/** A recorded death proof naming `old` as the dead runtime. */
async function recordDeath(pool: PostgresPool, old: number, replacement: number, expected: number) {
  await pool.query(`INSERT INTO studio_revision_recoveries VALUES ('dep-1', $1, $2, 'sha256:abc', $3, $4, $5, $6, 'admission',
    (extract(epoch from clock_timestamp()) * 1000)::bigint)`, [key(old), key(replacement), `container-${old}`, `death-${old}`, expected, expected + 1]);
}
/** A queued, unowned run row. */
async function queuedRun(pool: PostgresPool, runId: string, status = "queued", ownerAttempt: string | null = null) {
  await pool.query(`INSERT INTO studio_runs (id, workflow_id, status, owner_attempt, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json) VALUES ($1, 'wf', $2, $3, 1, 'trace', 'now', 'now', 'now', '{}', '{}', '[]', '[]')`, [runId, status, ownerAttempt]);
}
/** Revision 1 holds generation 1 of dep-1. */
async function admitted() {
  const both = await pair();
  await register(both.first, 1);
  await activate(both.first, 1, 0);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return both;
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", runId, runtime: runtime(1), admittedGeneration: 1, attemptId: `attempt-${runId}`,
  threadId: "thread-1", request: { input: "hello", options: { n: 1 } }, revisionDigest: "sha256:abc", ...extra
});
const count = async (pool: PostgresPool) => Number((await pool.query("SELECT COUNT(*) AS n FROM studio_revision_work")).rows[0]?.n);

describe.skipIf(skip)("revision work schema (postgres)", () => {
  it("is created with the planned columns when a store opens, without any behavior (postgres)", async () => {
    const { first } = await pair();
    const columns = (await first.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'studio_revision_work' ORDER BY ordinal_position`)).rows.map((column) => column.column_name);
    expect(columns).toEqual(["deployment_id", "run_id", "runtime_identity", "admitted_generation", "attempt_id", "thread_id",
      "request_json", "revision_digest", "accepted_at", "state", "terminal_at"]);
    expect(await count(first)).toBe(0);
    expect(await P("acceptedQueuedWork")(first, "dep-1")).toEqual([]);
  });
});

describe.skipIf(skip)("reserveRevisionWork (postgres)", () => {
  it("accepted response never precedes durable revision reservation (postgres)", async () => {
    const { first, second } = await admitted();
    const result = await P("reserveRevisionWork")(first, input("run-1"));
    // The reservation has resolved, so the "accepted" response may now be sent: another pool must already see it.
    const row = (await second.query("SELECT * FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0];
    expect(result).toMatchObject({ reserved: true });
    expect(typeof result.acceptedAt).toBe("number");
    expect(row).toMatchObject({ deployment_id: "dep-1", run_id: "run-1", admitted_generation: 1, attempt_id: "attempt-run-1", thread_id: "thread-1", state: "queued", terminal_at: null });
    expect(JSON.parse(String(row?.request_json))).toEqual({ input: "hello", options: { n: 1 } });
    expect(row?.runtime_identity).toBe(JSON.stringify(runtime(1)));
    expect(Number(row?.accepted_at)).toBeGreaterThan(0);
    expect(result.acceptedAt).toBe(Number(row?.accepted_at));
  });

  it("leaves no row, so nothing may be accepted, when admission or the lease is not current (postgres)", async () => {
    const { first, second } = await admitted();
    await expect(P("reserveRevisionWork")(first, input("stale", { admittedGeneration: 2 }))).rejects.toThrow("Revision ownership lost");
    await expect(P("reserveRevisionWork")(first, input("stranger", { runtime: runtime(2) }))).rejects.toThrow("Revision ownership lost");
    await first.query("UPDATE studio_runtime_leases SET expires_at = 0");
    await expect(P("reserveRevisionWork")(first, input("expired"))).rejects.toThrow("Revision ownership lost");
    expect(await count(second)).toBe(0);
  });

  it("two connections cannot reserve one idempotency key twice (postgres)", async () => {
    const { first, second } = await admitted();
    const [one, two] = await Promise.all([P("reserveRevisionWork")(first, input("run-1")),
      P("reserveRevisionWork")(second, input("run-1", { attemptId: "attempt-other", request: { input: "changed" } }))]);
    const winner = one.reserved === true ? "attempt-run-1" : "attempt-other";
    expect([one, two].filter((result) => result.reserved === true)).toHaveLength(1);
    expect([one, two].find((result) => result.reserved === false)).toEqual({ reserved: false, reason: "duplicate", state: "queued", attemptId: winner });
    expect(await count(first)).toBe(1);
    expect((await P("reserveRevisionWork")(second, input("run-1", { attemptId: "attempt-third" })))).toEqual({ reserved: false, reason: "duplicate", state: "queued", attemptId: winner });
    expect((await first.query("SELECT attempt_id FROM studio_revision_work")).rows).toEqual([{ attempt_id: winner }]);
  });

  it("refuses everything while OMEGA_DEPLOY_REVISION_OVERLAP is off (=0, false, off, no, any case or spacing, or an unrecognised value), and writes nothing (postgres)", async () => {
    const reserve = P("reserveRevisionWork");
    const { first } = await admitted();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true); // an unrecognised value logs one value-free line
    for (const value of ["0", "false", "off", "no", " FALSE ", "maybe"]) {
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", value);
      expect(revisionOverlapEnabled()).toBe(false);
      await expect(reserve(first, input("off"))).rejects.toThrow("Revision overlap is not enabled");
    }
    expect(await count(first)).toBe(0);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(revisionOverlapEnabled()).toBe(true);
  });

  it("refuses a request that cannot be replayed, and invalid fields, without a row (postgres)", async () => {
    const reserve = P("reserveRevisionWork");
    const { first } = await admitted();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [{ request: cyclic }, { request: { run: () => 1 } }, { request: { big: "x".repeat(1_048_577) } }, { request: undefined },
      { runId: "" }, { runId: "x".repeat(257) }, { attemptId: "" }, { revisionDigest: "" }, { threadId: 5 }, { admittedGeneration: 0 }, { admittedGeneration: 1.5 }]) {
      await expect(reserve(first, input("bad", bad as Record<string, unknown>))).rejects.toThrow();
    }
    expect(await count(first)).toBe(0);
  });

  it("stores a missing thread as NULL and reads the row back (postgres)", async () => {
    const { first, second } = await admitted();
    const { threadId: _omit, ...withoutThread } = input("run-2");
    await P("reserveRevisionWork")(first, withoutThread);
    const row = await P("readRevisionWork")(second, "run-2");
    expect(row).toMatchObject({ runId: "run-2", threadId: null, state: "queued", attemptId: "attempt-run-2", admittedGeneration: 1, terminalAt: null });
    expect(typeof row.acceptedAt).toBe("number");
    expect(await P("readRevisionWork")(second, "missing")).toBeUndefined();
  });

  it("never lowers or wraps: the row keeps the generation it was admitted under after admission moves on (postgres)", async () => {
    const { first, second } = await admitted();
    await P("reserveRevisionWork")(first, input("run-1"));
    await register(second, 2);
    await activate(second, 2, 1);
    await expect(P("reserveRevisionWork")(first, input("run-late"))).rejects.toThrow("Revision ownership lost");
    expect((await P("readRevisionWork")(second, "run-1"))?.admittedGeneration).toBe(1);
    expect(await P("readRevisionWork")(second, "run-late")).toBeUndefined();
  });
});

describe.skipIf(skip)("revision work request size (postgres)", () => {
  const bytesInput = (request: unknown) => ({ deploymentId: "dep-1", runId: "run-1", runtime: runtime(1), admittedGeneration: 1, attemptId: "attempt-1", revisionDigest: "sha256:abc", request });
  const MIB = 1_048_576;
  // checkRevisionWork is pure; the Postgres module validates with the SQLite module's own check.
  const check = (request: unknown) => (mod.checkRevisionWork as ((given: unknown) => { requestJson: string }) | undefined ?? (() => { throw new Error("postgres-revision-work does not export checkRevisionWork"); }))(bytesInput(request));

  it("a request JSON over 1 MiB of UTF-8 bytes is refused even when it is under 1 Mi characters (postgres)", async () => {
    const request = { text: "é".repeat(700_000) }; // 700,000 characters, 1,400,000 bytes
    expect(JSON.stringify(request).length).toBeLessThan(MIB);
    expect(() => check(request)).toThrow("Invalid revision work request");
    const { first } = await admitted();
    await expect(P("reserveRevisionWork")(first, input("run-1", { request }))).rejects.toThrow("Invalid revision work request");
    expect(await count(first)).toBe(0);
  });

  it("(control) a request of 1 MiB of ASCII minus the JSON frame is accepted, and one byte over is refused (postgres)", async () => {
    const frame = JSON.stringify({ text: "" }).length;
    expect(check({ text: "a".repeat(MIB - frame) }).requestJson.length).toBe(MIB);
    expect(() => check({ text: "a".repeat(MIB - frame + 1) })).toThrow("Invalid revision work request");
    const { first } = await admitted();
    await expect(P("reserveRevisionWork")(first, input("run-1", { request: { text: "a".repeat(MIB - frame) } }))).resolves.toMatchObject({ reserved: true });
    expect(Buffer.byteLength(String((await first.query("SELECT request_json FROM studio_revision_work")).rows[0]?.request_json))).toBe(MIB);
  });

  it("(control) a multi-byte request under 1 MiB of bytes is accepted (postgres)", async () => {
    expect(check({ text: "é".repeat(400_000) }).requestJson.length).toBeGreaterThan(400_000);
    const { first } = await admitted();
    await P("reserveRevisionWork")(first, input("run-1", { request: { text: "é".repeat(400_000) } }));
    expect(JSON.parse(String((await first.query("SELECT request_json FROM studio_revision_work")).rows[0]?.request_json))).toEqual({ text: "é".repeat(400_000) });
  });
});

describe.skipIf(skip)("thread holder death proof (postgres)", () => {
  const claim = (revisionNumber: number, threadId: string, attemptId: string) => ({
    deploymentId: "dep-1", threadId, runId: attemptId, attemptId, runtime: runtime(revisionNumber) });
  const holders = async (pool: PostgresPool) => (await pool.query("SELECT thread_id, attempt_id, runtime_identity FROM studio_thread_admission")).rows;
  /** Revision 1 holds generation 1 and the thread; revision 2 is registered but not yet the admitted runtime. */
  async function held() {
    const { first, second } = await pair();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    await register(first, 1);
    await activate(first, 1, 0);
    expect(await P("reserveThreadAdmission")(first, claim(1, "thread-1", "attempt-old"))).toEqual({ reserved: true });
    await register(second, 2);
    /** Revision 2 becomes the admitted runtime (generation 2), as it does after the old one is gone. */
    const takeOver = () => activate(second, 2, 1);
    const death = () => recordDeath(second, 1, 2, 1);
    return { first, second, takeOver, death };
  }

  it("a thread held by a runtime with a recorded death proof is admitted to a live runtime (postgres)", async () => {
    const { first, second, takeOver, death } = await held();
    await death();
    await takeOver();
    expect(await P("reserveThreadAdmission")(second, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: true });
    expect(await holders(first)).toEqual([expect.objectContaining({ thread_id: "thread-1", attempt_id: "attempt-new", runtime_identity: key(2) })]);
  });

  it("a thread held by a runtime whose lease is revoked is admitted to a live runtime (postgres)", async () => {
    const { first, second, takeOver } = await held();
    await first.query("UPDATE studio_runtime_leases SET phase = 'revoked' WHERE identity LIKE '%runtime-1%'");
    await takeOver();
    expect(await P("reserveThreadAdmission")(second, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: true });
    expect(await holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-new" })]);
  });

  it("(control) a holder whose lease merely expired, with no death proof, still refuses (postgres)", async () => {
    const { first, second, takeOver } = await held();
    await first.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity LIKE '%runtime-1%'");
    await takeOver();
    expect(await P("reserveThreadAdmission")(second, claim(2, "thread-1", "attempt-new"))).toEqual({ reserved: false, runId: "attempt-old", attemptId: "attempt-old" });
    expect(await holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-old" })]);
  });

  it("(control) a live holder still refuses another attempt (postgres)", async () => {
    const { first, second } = await held();
    expect(await P("reserveThreadAdmission")(first, claim(1, "thread-1", "attempt-other"))).toEqual({ reserved: false, runId: "attempt-old", attemptId: "attempt-old" });
    expect(await P("reserveThreadAdmission")(first, claim(1, "thread-1", "attempt-old"))).toEqual({ reserved: true });
    expect(await holders(second)).toHaveLength(1);
  });

  it("(control) a death proof for another runtime does not free the thread (postgres)", async () => {
    const { first, second, takeOver } = await held();
    await register(second, 3);
    await takeOver();
    await recordDeath(second, 3, 2, 2);
    expect(await P("reserveThreadAdmission")(second, claim(2, "thread-1", "attempt-new"))).toMatchObject({ reserved: false });
    expect(await holders(first)).toEqual([expect.objectContaining({ attempt_id: "attempt-old" })]);
  });
});

describe.skipIf(skip)("settle, queue and adoption gates (postgres)", () => {
  it("settles accepted work once and releases its thread, only for its attempt and a live lease (postgres)", async () => {
    const { first, second } = await admitted();
    await P("reserveRevisionWork")(first, input("run-1"));
    await P("reserveThreadAdmission")(first, { deploymentId: "dep-1", threadId: "thread-1", runId: "run-1", attemptId: "attempt-run-1", runtime: runtime(1) });
    expect(await P("settleRevisionWork")(second, "run-1", "attempt-other", "terminal", runtime(1))).toBe(false);
    await expect(P("settleRevisionWork")(second, "run-1", "attempt-run-1", "terminal", runtime(2))).rejects.toThrow("Revision ownership lost");
    expect(await P("settleRevisionWork")(second, "run-1", "attempt-run-1", "terminal", runtime(1))).toBe(true);
    expect(await P("settleRevisionWork")(second, "run-1", "attempt-run-1", "cancelled", runtime(1))).toBe(false);
    const row = await P("readRevisionWork")(first, "run-1");
    expect(row).toMatchObject({ state: "terminal" });
    expect(typeof row.terminalAt).toBe("number");
    expect((await first.query("SELECT 1 FROM studio_thread_admission")).rows).toHaveLength(0);
    expect(await P("settleRevisionWork")(second, "missing", "attempt-run-1", "terminal", runtime(1))).toBe(false);
  });

  it("releases and binds a thread only for the attempt that holds it, inside the caller's transaction (postgres)", async () => {
    const { first } = await admitted();
    await P("reserveThreadAdmission")(first, { deploymentId: "dep-1", threadId: "thread-1", runId: "attempt-a", attemptId: "attempt-a", runtime: runtime(1) });
    expect(await transaction(first, "bind", (sql) => P("bindThreadAdmission")(sql, "dep-1", "thread-1", "attempt-b", "run-b"))).toBe(false);
    expect(await transaction(first, "bind", (sql) => P("bindThreadAdmission")(sql, "dep-1", "thread-1", "attempt-a", "run-a"))).toBe(true);
    expect((await first.query("SELECT run_id, attempt_id FROM studio_thread_admission")).rows).toEqual([{ run_id: "run-a", attempt_id: "run-a" }]);
    expect(await transaction(first, "release", (sql) => P("releaseThreadAdmission")(sql, "dep-1", "thread-1", "attempt-a"))).toBe(false);
    expect(await transaction(first, "release", (sql) => P("releaseThreadAdmission")(sql, "dep-1", "thread-1", "run-a"))).toBe(true);
    expect((await first.query("SELECT 1 FROM studio_thread_admission")).rows).toHaveLength(0);
  });

  it("records and ends a queued run's accepted work inside the caller's transaction, and lists only unowned queued work oldest first (postgres)", async () => {
    const { first, second } = await admitted();
    const record = P("recordQueuedRevisionWork"), end = P("endQueuedRevisionWork");
    const run = (runId: string) => ({ runId, threadId: null, request: { input: runId }, createdAt: "2026-01-01T00:00:00.000Z", afterThread: false, startAfter: 5 });
    for (const runId of ["q-1", "q-2", "q-3"]) {
      await queuedRun(first, runId);
      await transaction(first, "queue", (sql) => record(sql, runtime(1), "sha256:abc", run(runId)));
    }
    await expect(transaction(first, "queue", (sql) => record(sql, runtime(1), "sha256:abc", run("q-1")))).rejects.toThrow("Revision ownership lost");
    await first.query("UPDATE studio_runs SET owner_attempt = 'a' WHERE id = 'q-2'");
    expect((await P("acceptedQueuedWork")(second, "dep-1")).map((row: { runId: string }) => row.runId)).toEqual(["q-1", "q-3"]);
    expect(JSON.parse(String((await first.query("SELECT request_json FROM studio_revision_work WHERE run_id = 'q-1'")).rows[0]?.request_json)))
      .toEqual({ kind: "queued", request: { input: "q-1" }, createdAt: "2026-01-01T00:00:00.000Z", afterThread: false, startAfter: 5 });
    await transaction(first, "end", (sql) => end(sql, "q-1", "cancelled"));
    expect((await P("acceptedQueuedWork")(second, "dep-1")).map((row: { runId: string }) => row.runId)).toEqual(["q-3"]);
    expect(await P("readRevisionWork")(second, "q-1")).toMatchObject({ state: "cancelled" });
  });

  it("refuses to record queued work while the deployment is stopped, with the stopped refusal (postgres)", async () => {
    const { first } = await admitted();
    await first.query("INSERT INTO studio_deployment_control VALUES ('dep-1', 1, 'stopped', 'operator', NULL, 0)");
    await queuedRun(first, "q-1");
    await expect(transaction(first, "queue", (sql) => P("recordQueuedRevisionWork")(sql, runtime(1), "sha256:abc",
      { runId: "q-1", threadId: null, request: {}, createdAt: "t", afterThread: false }))).rejects.toThrow("This deployment is stopped; new work is refused until it is resumed");
    expect(await count(first)).toBe(0);
  });

  it("adopts only same-code queued work whose owner's lease ended, revoking that lease, and returns it for the caller's queuedBy (postgres)", async () => {
    const { first, second } = await admitted();
    for (const runId of ["q-1", "q-2"]) {
      await queuedRun(first, runId);
      await transaction(first, "queue", (sql) => P("recordQueuedRevisionWork")(sql, runtime(1), runId === "q-1" ? "sha256:abc" : "sha256:other",
        { runId, threadId: null, request: { input: runId }, createdAt: "t", afterThread: true }));
    }
    await register(second, 2);
    await activate(second, 2, 1);
    const adopt = P("adoptRevisionQueue");
    const queuedBy = { pid: 7, server: "server-2" };
    // The old owner still holds a live (draining) lease: nothing is taken.
    expect(await adopt(second, runtime(2), "sha256:abc", queuedBy)).toEqual([]);
    await first.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(1)]);
    expect(await adopt(second, runtime(2), "sha256:abc", queuedBy)).toEqual([{ runId: "q-1", request: { kind: "queued", request: { input: "q-1" }, createdAt: "t", afterThread: true } }]);
    expect((await first.query("SELECT phase, sequence FROM studio_runtime_leases WHERE identity = $1", [key(1)])).rows[0]).toEqual({ phase: "revoked", sequence: 2 });
    expect((await P("readRevisionWork")(first, "q-1"))?.runtimeIdentity).toBe(key(2));
    expect((await P("readRevisionWork")(first, "q-2"))?.runtimeIdentity).toBe(key(1));
    await first.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(2)]);
    await expect(adopt(second, runtime(2), "sha256:abc", queuedBy)).rejects.toThrow("Revision ownership lost");
  });

  it("adopts queued work whose request holds a NUL or a lone surrogate, as the SQLite store does (postgres)", async () => {
    const { first, second } = await admitted();
    const request = { input: "a\u0000b", odd: "\ud800" };
    await queuedRun(first, "q-1");
    await transaction(first, "queue", (sql) => P("recordQueuedRevisionWork")(sql, runtime(1), "sha256:abc", { runId: "q-1", threadId: null, request, createdAt: "t", afterThread: false }));
    await register(second, 2);
    await activate(second, 2, 1);
    await first.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(1)]);
    expect(await P("adoptRevisionQueue")(second, runtime(2), "sha256:abc", { pid: 7, server: "server-2" }))
      .toEqual([{ runId: "q-1", request: { kind: "queued", request, createdAt: "t", afterThread: false } }]);
  });
});
