// Recovery mapping and death-proof validation. Two real SQLite connections on one file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const load = () => import("./revision-recovery.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function admitted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-recovery-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  const first = await open(1), second = await open(2);
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
const proof = (extra: Record<string, unknown> = {}) => ({ receiptId: "death-1", deploymentId: "dep-1", containerId: "container-1", incarnation: "boot-1", ...extra });
const recovery = (extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", oldRuntime: runtime(1), replacementRuntime: runtime(2), revisionDigest: "sha256:abc", containerId: "container-1",
  expectedGeneration: 1, resultingGeneration: 2, kind: "admission", deathProof: proof(), ...extra });
const rows = (store: StudioDevStore) => store.sqlite.prepare("SELECT * FROM studio_revision_recoveries").all();

describe("recovery schema", () => {
  it("is created with the planned columns when a store opens", async () => {
    const { first } = await admitted();
    expect(first.sqlite.prepare("PRAGMA table_info(studio_revision_recoveries)").all().map((c) => c.name)).toEqual([
      "deployment_id", "old_identity", "replacement_identity", "revision_digest", "container_id", "death_receipt_id",
      "expected_generation", "resulting_generation", "kind", "completed_at"]);
  });
});

describe("death-proof validation", () => {
  it("lease expiry alone never authorizes replacement", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(recordRevisionRecovery(second.sqlite, recovery({ deathProof: undefined }))).toEqual({ recorded: false, reason: "no_proof" });
    expect(recordRevisionRecovery(second.sqlite, recovery({ deathProof: {} }))).toEqual({ recorded: false, reason: "no_proof" });
    expect(rows(first)).toEqual([]);
  });

  it.each([
    ["another incarnation", { incarnation: "boot-9" }],
    ["another container", { containerId: "container-9" }],
    ["another deployment", { deploymentId: "dep-2" }],
    ["a pid instead of a container", { containerId: 4242 }]
  ])("a proof for %s is refused and writes nothing", async (_name, override) => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    expect(recordRevisionRecovery(second.sqlite, recovery({ deathProof: proof(override) }))).toEqual({ recorded: false, reason: "proof_mismatch" });
    expect(rows(first)).toEqual([]);
  });

  it("refuses a recovery that names a stale generation or a runtime that does not own admission", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    expect(recordRevisionRecovery(second.sqlite, recovery({ expectedGeneration: 7, resultingGeneration: 8 }))).toEqual({ recorded: false, reason: "generation" });
    expect(recordRevisionRecovery(second.sqlite, recovery({ oldRuntime: runtime(2), replacementRuntime: runtime(3), deathProof: proof({ incarnation: "boot-2" }) }))).toEqual({ recorded: false, reason: "generation" });
    expect(rows(first)).toEqual([]);
  });

  it("never lets the generation stay or decrease, and validates every field", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    for (const bad of [{ resultingGeneration: 1 }, { resultingGeneration: 0 }, { kind: "other" }, { revisionDigest: "" }, { containerId: "" }, { expectedGeneration: 1.5 }]) {
      expect(() => recordRevisionRecovery(second.sqlite, recovery(bad))).toThrow("Invalid revision recovery");
    }
    expect(rows(first)).toEqual([]);
  });
});

describe("recording and idempotency", () => {
  it("records the mapping once, visible from the other connection", async () => {
    const { recordRevisionRecovery, readRevisionRecovery } = await load();
    const { first, second } = await admitted();
    const done = recordRevisionRecovery(second.sqlite, recovery());
    expect(done).toMatchObject({ recorded: true, replayed: false, mapping: { deploymentId: "dep-1", kind: "admission", expectedGeneration: 1, resultingGeneration: 2, deathReceiptId: "death-1", containerId: "container-1" } });
    expect(readRevisionRecovery(first.sqlite, "dep-1", runtime(1))).toEqual(done.recorded ? done.mapping : undefined);
    expect(rows(first)).toHaveLength(1);
    // Recording never moves admission: that is a later slice's transfer.
    expect(first.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = 'dep-1'").get()?.generation).toBe(1);
  });

  it("duplicate death receipt returns the same recovery mapping", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    const one = recordRevisionRecovery(second.sqlite, recovery());
    const two = recordRevisionRecovery(first.sqlite, recovery());
    expect(two).toMatchObject({ recorded: true, replayed: true });
    expect(two.recorded && one.recorded && two.mapping).toEqual(one.recorded ? one.mapping : null);
    expect(rows(first)).toHaveLength(1);
  });

  it("a reused receipt or replacement for different content is refused", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    recordRevisionRecovery(second.sqlite, recovery());
    expect(recordRevisionRecovery(first.sqlite, recovery({ revisionDigest: "sha256:other" }))).toEqual({ recorded: false, reason: "receipt_conflict" });
    expect(recordRevisionRecovery(first.sqlite, recovery({ oldRuntime: { ...runtime(1), runtimeId: "runtime-1b" }, deathProof: proof() }))).toMatchObject({ recorded: false });
    expect(rows(first)).toHaveLength(1);
  });

  it("refuses a second recovery of the same old runtime with another receipt", async () => {
    const { recordRevisionRecovery } = await load();
    const { first, second } = await admitted();
    recordRevisionRecovery(second.sqlite, recovery());
    expect(recordRevisionRecovery(first.sqlite, recovery({ deathProof: proof({ receiptId: "death-2" }) }))).toEqual({ recorded: false, reason: "already_recovered" });
    expect(rows(first)).toHaveLength(1);
  });
});

describe("flag off", () => {
  it("refuses every call while OMEGA_DEPLOY_REVISION_OVERLAP is not 1 and writes nothing", async () => {
    const { recordRevisionRecovery, readRevisionRecovery } = await load();
    const { first } = await admitted();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(() => recordRevisionRecovery(first.sqlite, recovery())).toThrow("Revision overlap is not enabled");
    expect(() => readRevisionRecovery(first.sqlite, "dep-1", runtime(1))).toThrow("Revision overlap is not enabled");
    expect(rows(first)).toEqual([]);
  });
});

// The atomic accepted-owner transfer. Everything a dead runtime owned moves to its replacement in one transaction.
const AT = "2026-11-19T00:00:00.000Z";
const key = (revision: number) => JSON.stringify(runtime(revision));
/** Revision 1 (dead) owns work with a thread hold, a running run, a claimed firing, a notice claim and obligations; revision 2 is prepared. */
async function owned(extra: { digest?: string } = {}) {
  const { recordRevisionRecovery } = await load();
  const { reserveRevisionWork, reserveThreadAdmission } = await import("./revision-work.js");
  const { recordDrainObligation } = await import("./revision-drain.js");
  const both = await admitted();
  const { first, second } = both;
  reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId: "run-1", runtime: runtime(1), admittedGeneration: 1, attemptId: "run-1", threadId: "thread-1",
    request: { input: "hi" }, revisionDigest: extra.digest ?? "sha256:abc" });
  reserveThreadAdmission(first.sqlite, { deploymentId: "dep-1", threadId: "thread-1", runId: "run-1", attemptId: "run-1", runtime: runtime(1) });
  first.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, owner_attempt, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json,
    checkpoints_json, owner_runtime) VALUES ('run-2', 'flow', 'running', 'attempt-old', 1, 'trace', ?, ?, ?, '{}', '{}', '[]', '[]', ?)`).run(AT, AT, AT, key(1));
  first.sqlite.prepare(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, state, created_at, owner_runtime, admitted_generation, reserved_run_id)
    VALUES ('cron-1', ?, 'idem-1', 'claimed', ?, ?, 1, 'run-cron')`).run(AT, AT, key(1));
  first.sqlite.prepare("INSERT INTO studio_notice_claims VALUES ('notice-1', 'dep-1', ?)").run(key(1));
  for (const [kind, objectId] of [["notice", "notice-1"], ["cleanup", "handle-1"]] as const) recordDrainObligation(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), kind, objectId });
  second.revisionOwnership.register(runtime(2), 60_000);
  return { ...both, record: (extra: Record<string, unknown> = {}) => recordRevisionRecovery(second.sqlite, recovery(extra)) };
}
const snapshot = (store: StudioDevStore) => ["studio_revision_work", "studio_thread_admission", "studio_cron_firings", "studio_notice_claims", "studio_revision_obligations"]
  .map((table) => store.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })));
const pendingTransfer = (store: StudioDevStore) => store.sqlite.prepare("SELECT runtime_identity, kind, state FROM studio_revision_obligations WHERE object_id LIKE 'transfer:%'").all().map((row) => ({ ...row }));

describe("atomic accepted-owner transfer", () => {
  it("dead predecessor transfer preserves old digest and firing identity while fencing the old attempt", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second, record } = await owned();
    expect(record()).toMatchObject({ recorded: true });
    const before = first.sqlite.prepare("SELECT accepted_at, revision_digest, admitted_generation, request_json FROM studio_revision_work WHERE run_id = 'run-1'").get();
    const done = transferRevisionOwnership(second.sqlite, "dep-1", runtime(1));
    expect(done).toMatchObject({ transferred: true, moved: { work: 1, threads: 1, firings: 1, notices: 1, runs: 1 } });
    expect(first.sqlite.prepare("SELECT runtime_identity, accepted_at, revision_digest, admitted_generation, request_json FROM studio_revision_work WHERE run_id = 'run-1'").get())
      .toMatchObject({ ...before, runtime_identity: key(2) });
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_thread_admission WHERE thread_id = 'thread-1'").get()?.runtime_identity).toBe(key(2));
    expect(first.sqlite.prepare("SELECT owner_runtime, idempotency_key, scheduled_at, reserved_run_id, admitted_generation FROM studio_cron_firings WHERE cron_id = 'cron-1'").get())
      .toMatchObject({ owner_runtime: key(2), idempotency_key: "idem-1", scheduled_at: AT, reserved_run_id: "run-cron", admitted_generation: 1 });
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_notice_claims WHERE notice_id = 'notice-1'").get()?.runtime_identity).toBe(key(2));
    // The old attempt is fenced: the run's owner and attempt moved, so the dead runtime's attempt can write nothing.
    const run = first.sqlite.prepare("SELECT owner_runtime, owner_attempt FROM studio_runs WHERE id = 'run-2'").get();
    expect(run?.owner_runtime).toBe(key(2));
    expect(run?.owner_attempt).not.toBe("attempt-old");
    expect(() => first.revisionOwnership.withAttempt("run-2", { attempt: "attempt-old", runtime: runtime(1) } as never, () => 1)).toThrow("Revision ownership lost");
    // Obligations keep their history: the old runtime's settled, the replacement's pending (cleanup handles included).
    expect(first.sqlite.prepare("SELECT runtime_identity, kind, object_id, state FROM studio_revision_obligations ORDER BY runtime_identity, kind").all().map((row) => ({ ...row }))).toEqual([
      { runtime_identity: key(1), kind: "cleanup", object_id: "handle-1", state: "settled" }, { runtime_identity: key(1), kind: "notice", object_id: "notice-1", state: "settled" },
      { runtime_identity: key(2), kind: "cleanup", object_id: "handle-1", state: "pending" }, { runtime_identity: key(2), kind: "notice", object_id: "notice-1", state: "pending" }]);
    // A repeat moves nothing more.
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: true, moved: { work: 0, threads: 0, firings: 0, notices: 0, runs: 0 } });
  });

  it("unsafe recovery remains an unresolved obligation", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second, record } = await owned({ digest: "sha256:other" });
    expect(record()).toMatchObject({ recorded: true });
    const before = snapshot(first);
    // Work accepted by other code than the recovery's digest is never reconstructed by this one.
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
    expect(snapshot(first).slice(0, 4)).toEqual(before.slice(0, 4));
    expect(first.sqlite.prepare("SELECT owner_runtime FROM studio_runs WHERE id = 'run-2'").get()?.owner_runtime).toBe(key(1));
    expect(pendingTransfer(first)).toEqual([{ runtime_identity: key(2), kind: "continuation", state: "pending" }]);
    // Asking again keeps the one obligation.
    transferRevisionOwnership(second.sqlite, "dep-1", runtime(1));
    expect(pendingTransfer(first)).toHaveLength(1);
  });

  it("admission-kind transfer requires the dead holder's lease phase active and its current admission", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second, record } = await owned();
    expect(record()).toMatchObject({ recorded: true });
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = ?").run(key(1));
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
    second.revisionOwnership.activate(runtime(2), 1, 1); // the successor now holds admission
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = ?").run(key(1));
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'").get()?.runtime_identity).toBe(key(1));
    expect(pendingTransfer(first)).toHaveLength(1);
  });

  it("drain-kind transfer requires the dead holder's lease phase draining and not the current admission holder", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second, record } = await owned();
    // The successor is admitted and the dead runtime is draining: a drain recovery is recorded and safe.
    second.revisionOwnership.activate(runtime(2), 1, 1);
    second.revisionOwnership.register(runtime(3), 60_000);
    expect(record({ kind: "drain", replacementRuntime: runtime(3), expectedGeneration: 2, resultingGeneration: 3 })).toMatchObject({ recorded: true });
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = ?").run(key(1));
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = ?").run(key(1));
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toMatchObject({ transferred: true, moved: { work: 1 } });
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'").get()?.runtime_identity).toBe(key(3));
  });

  it("(control) with no recorded recovery nothing moves", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second } = await owned();
    const before = snapshot(first);
    expect(transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toEqual({ transferred: false, reason: "no_recovery" });
    expect(snapshot(first)).toEqual(before);
  });

  it("on by default; =0 turns it off and moves nothing (the transfer is refused)", async () => {
    const { transferRevisionOwnership } = await load();
    const { first, second, record } = await owned();
    expect(record()).toMatchObject({ recorded: true });
    const before = snapshot(first);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(() => transferRevisionOwnership(second.sqlite, "dep-1", runtime(1))).toThrow("Revision overlap is not enabled");
    expect(snapshot(first)).toEqual(before);
  });
});

// Admission-owner versus draining-owner recovery, composed in one transaction each.
const ledger = (store: StudioDevStore) => store.sqlite.prepare("SELECT generation, identity, expected_identity AS predecessor FROM studio_admission_ledger ORDER BY generation").all().map((row) => ({ ...row }));
const admission = (store: StudioDevStore) => ({ ...store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'").get() });
const phaseOf = (store: StudioDevStore, revision: number) => store.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(key(revision))?.phase;

describe("admission-owner versus draining-owner recovery", () => {
  it("expired admitted owner is replaced at generation plus one after proven death", async () => {
    const { recoverRevisionOwner } = await load();
    const { issueAdmissionTicket } = await import("./revision-tickets.js");
    const { first, second } = await owned();
    issueAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "request-dead", runtime: runtime(1), bodyTimeoutMs: 5_000 });
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(1));
    const done = recoverRevisionOwner(second.sqlite, { ...recovery(), observedControlVersion: 0 } as never);
    expect(done).toMatchObject({ recovered: true, replayed: false, generation: 2 });
    expect(admission(first)).toEqual({ generation: 2, identity: key(2) });
    expect(ledger(first)).toEqual([{ generation: 1, identity: key(1), predecessor: null }, { generation: 2, identity: key(2), predecessor: key(1) }]);
    expect([phaseOf(first, 1), phaseOf(first, 2)]).toEqual(["revoked", "active"]);
    expect(first.sqlite.prepare("SELECT state FROM studio_admission_tickets WHERE request_id = 'request-dead'").get()?.state).toBe("cancelled");
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'").get()?.runtime_identity).toBe(key(2));
    expect(first.sqlite.prepare("SELECT revision_digest FROM studio_revision_work WHERE run_id = 'run-1'").get()?.revision_digest).toBe("sha256:abc");
  });

  it("recovering a dead draining owner never steals fresh admission", async () => {
    const { recoverRevisionOwner } = await load();
    const { first, second } = await owned();
    second.revisionOwnership.activate(runtime(2), 1, 1);
    second.revisionOwnership.register(runtime(3), 60_000);
    const done = recoverRevisionOwner(second.sqlite, { ...recovery({ kind: "drain", replacementRuntime: runtime(3), expectedGeneration: 2, resultingGeneration: 3 }), observedControlVersion: 0 } as never);
    expect(done).toMatchObject({ recovered: true, generation: 2 });
    expect(admission(first)).toEqual({ generation: 2, identity: key(2) });
    expect(ledger(first)).toHaveLength(2);
    expect([phaseOf(first, 1), phaseOf(first, 2), phaseOf(first, 3)]).toEqual(["revoked", "active", "draining"]);
    expect(first.sqlite.prepare("SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'").get()?.runtime_identity).toBe(key(3));
  });

  it("recovery retry never increments generation twice", async () => {
    const { recoverRevisionOwner } = await load();
    const { first, second } = await owned();
    const input = { ...recovery(), observedControlVersion: 0 } as never;
    expect(recoverRevisionOwner(second.sqlite, input)).toMatchObject({ recovered: true, replayed: false, generation: 2 });
    expect(recoverRevisionOwner(second.sqlite, input)).toMatchObject({ recovered: true, replayed: true, generation: 2 });
    expect(admission(first)).toEqual({ generation: 2, identity: key(2) });
    expect(ledger(first)).toHaveLength(2);
  });

  it("a changed deployment control since it was observed refuses the recovery and moves nothing", async () => {
    const { recoverRevisionOwner } = await load();
    const { first, second } = await owned();
    const before = snapshot(first);
    expect(recoverRevisionOwner(second.sqlite, { ...recovery(), observedControlVersion: 5 } as never)).toMatchObject({ recovered: false, reason: "control" });
    expect(admission(first)).toEqual({ generation: 1, identity: key(1) });
    expect(snapshot(first)).toEqual(before);
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_recoveries").get()?.n).toBe(0);
  });

  it("an unsafe recovery leaves admission and the old lease alone and an unresolved obligation", async () => {
    const { recoverRevisionOwner } = await load();
    const { first, second } = await owned({ digest: "sha256:other" });
    expect(recoverRevisionOwner(second.sqlite, { ...recovery(), observedControlVersion: 0 } as never)).toMatchObject({ recovered: false, reason: "unsafe" });
    expect(admission(first)).toEqual({ generation: 1, identity: key(1) });
    expect([phaseOf(first, 1), phaseOf(first, 2)]).toEqual(["active", "prepared"]);
    expect(pendingTransfer(first)).toHaveLength(1);
  });

  it("on by default; =0 turns it off and moves nothing (the recovery is refused)", async () => {
    const { recoverRevisionOwner } = await load();
    const { first, second } = await owned();
    const before = snapshot(first);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(() => recoverRevisionOwner(second.sqlite, { ...recovery(), observedControlVersion: 0 } as never)).toThrow("Revision overlap is not enabled");
    expect(snapshot(first)).toEqual(before);
    expect(admission(first)).toEqual({ generation: 1, identity: key(1) });
  });
});
