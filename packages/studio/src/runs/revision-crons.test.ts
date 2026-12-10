// Cron claim plus reservation. Two real SQLite connections on one file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
// A fenced claim moves the cron's next time, records the firing with its owner runtime, admitted generation and reserved run
// id, and reserves the accepted work, in one IMMEDIATE transaction that also proves the claimer holds current admission.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, studioCronIdempotencyKey, type StudioCronFiring, type StudioCronRow } from "./crons.js";

const load = () => import("./revision-crons.js");
const BY = studioCronCreatedBy(`sha256:${"cd".repeat(32)}`);
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => JSON.stringify(runtime(revision));
const START = Date.parse("2026-11-19T10:00:30.000Z");

async function twoRuntimes() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-crons-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location: file });
    stores.push(store);
    return store;
  };
  const first = await open(), second = await open();
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  const now = { at: START };
  const crons = [new StudioCronStore(first.sqlite, () => now.at), new StudioCronStore(second.sqlite, () => now.at)] as const;
  const cron = crons[0].create({ threadId: null, entryId: "agent", schedule: parseStudioCronSchedule("* * * * *", "UTC"), request: { input: { text: "tick" } }, createdBy: BY });
  now.at = Date.parse(cron.nextRunAt!) + 1_000;
  return { first, second, crons, cron, now };
}
const claim = (runId: string, revision = 1, generation = 1) => ({ runtime: runtime(revision), admittedGeneration: generation, runId, attemptId: `attempt-${runId}`, revisionDigest: `sha256:rev-${revision}` });
const next = (row: StudioCronRow) => Date.parse(row.nextRunAt!) + 60_000;
const firings = (store: StudioDevStore) => store.sqlite.prepare("SELECT cron_id, scheduled_at, state, owner_runtime, admitted_generation, reserved_run_id FROM studio_cron_firings ORDER BY scheduled_at").all();
const work = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id, runtime_identity, admitted_generation, revision_digest, state, request_json FROM studio_revision_work ORDER BY run_id").all();

describe("revision cron claims", () => {
  it("adds the owner runtime, admitted generation and reserved run id columns to firing records", async () => {
    const { first } = await twoRuntimes();
    const columns = first.sqlite.prepare("PRAGMA table_info(studio_cron_firings)").all().map((c) => [c.name, c.type]);
    expect(columns).toEqual(expect.arrayContaining([["owner_runtime", "TEXT"], ["admitted_generation", "INTEGER"], ["reserved_run_id", "TEXT"]]));
  });

  it("a draining cron scheduler cannot consume the next revision's scheduled firing", async () => {
    await load();
    const { first, second, crons, cron } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    // Revision 2 takes admission; revision 1's lease drains but stays unexpired.
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    expect(first.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(key(1))).toEqual({ phase: "draining" });
    expect(() => crons[0].claimForRevision(cron, next(cron), claim("run-old"))).toThrow("Revision ownership lost");
    expect(crons[0].get(cron.id)?.nextRunAt).toBe(cron.nextRunAt);
    expect(firings(first)).toEqual([]);
    expect(work(first)).toEqual([]);
    // The next revision claims that same scheduled firing, and its work is reserved with it.
    const taken = crons[1].claimForRevision(cron, next(cron), claim("run-new", 2, 2));
    expect(taken).toMatchObject({ claimed: true, runId: "run-new", firing: { scheduledAt: cron.nextRunAt, idempotencyKey: studioCronIdempotencyKey(cron.id, cron.nextRunAt!) } });
    expect(firings(second)).toEqual([{ cron_id: cron.id, scheduled_at: cron.nextRunAt, state: "claimed", owner_runtime: key(2), admitted_generation: 2, reserved_run_id: "run-new" }]);
    expect(work(second)).toEqual([expect.objectContaining({ run_id: "run-new", runtime_identity: key(2), admitted_generation: 2, revision_digest: "sha256:rev-2", state: "queued" })]);
    expect(JSON.parse(String(work(second)[0]!.request_json))).toEqual({
      kind: "cron", cronId: cron.id, scheduledAt: cron.nextRunAt, idempotencyKey: studioCronIdempotencyKey(cron.id, cron.nextRunAt!), request: { input: { text: "tick" } }
    });
  });

  it("a draining scheduler cannot advance missed times either", async () => {
    const { first, second, crons, cron, now } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    now.at = Date.parse(cron.nextRunAt!) + 5 * 60_000;
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    expect(() => crons[0].skipMissed(cron, now.at, { runtime: runtime(1), admittedGeneration: 1 })).toThrow("Revision ownership lost");
    expect(crons[0].get(cron.id)).toMatchObject({ nextRunAt: cron.nextRunAt, lastSkippedAt: null });
    expect(crons[1].skipMissed(cron, now.at, { runtime: runtime(2), admittedGeneration: 2 })).toBe(true);
    expect(crons[1].get(cron.id)?.lastSkippedAt).not.toBeNull();
    expect(first.sqlite.prepare("SELECT 1 FROM studio_cron_firings").all()).toEqual([]);
  });

  it("two connections cannot claim one scheduled firing twice", async () => {
    const { first, crons, cron } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(crons[0].claimForRevision(cron, next(cron), claim("run-a"))).toMatchObject({ claimed: true });
    expect(crons[1].claimForRevision(cron, next(cron), claim("run-b"))).toEqual({ claimed: false, reason: "taken" });
    expect(work(first).map((row) => row.run_id)).toEqual(["run-a"]);
    expect(firings(first)).toHaveLength(1);
  });

  it("a stopped deployment or a reused run id consumes nothing", async () => {
    const { writeDeploymentControl } = await import("../store/revision-control.js");
    const { reserveRevisionWork } = await import("../store/revision-work.js");
    const { first, crons, cron } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId: "used", runtime: runtime(1), admittedGeneration: 1, attemptId: "a", request: {}, revisionDigest: "d" });
    expect(crons[0].claimForRevision(cron, next(cron), claim("used"))).toEqual({ claimed: false, reason: "duplicate" });
    expect(crons[0].get(cron.id)?.nextRunAt).toBe(cron.nextRunAt);
    writeDeploymentControl(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), expectedVersion: 0, mode: "stopped", actor: "operator" });
    expect(crons[1].claimForRevision(cron, next(cron), claim("fresh"))).toEqual({ claimed: false, reason: "stopped" });
    expect(crons[0].get(cron.id)?.nextRunAt).toBe(cron.nextRunAt);
    expect(firings(first)).toEqual([]);
    expect(work(first).map((row) => row.run_id)).toEqual(["used"]);
  });

  it("a legacy incomplete claim blocks overlap claims of its cron until it is settled", async () => {
    const { first, crons, cron, now } = await twoRuntimes();
    const legacy = crons[0].claim(cron, next(cron));
    expect(legacy).toBeDefined();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const later = crons[0].get(cron.id)!;
    now.at = Date.parse(later.nextRunAt!) + 1_000;
    expect(crons[1].claimForRevision(later, next(later), claim("blocked"))).toEqual({ claimed: false, reason: "legacy_claim" });
    expect(crons[1].get(cron.id)?.nextRunAt).toBe(later.nextRunAt);
    crons[0].settle(cron.id, legacy!.scheduledAt, { runId: "legacy-run" });
    expect(crons[1].claimForRevision(later, next(later), claim("allowed"))).toMatchObject({ claimed: true });
    expect(work(first).map((row) => row.run_id)).toEqual(["allowed"]);
  });

  it("a legacy claim stuck on one cron does not block overlap claims of another cron", async () => {
    const { first, crons, cron, now } = await twoRuntimes();
    const other = crons[0].create({ threadId: null, entryId: "agent", schedule: parseStudioCronSchedule("* * * * *", "UTC"), request: { input: { text: "other" } }, createdBy: BY });
    expect(crons[0].claim(cron, next(cron))).toBeDefined();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    now.at = Date.parse(other.nextRunAt!) + 1_000;
    expect(crons[1].claimForRevision(other, next(other), claim("other-run"))).toMatchObject({ claimed: true });
    expect(work(first).map((row) => row.run_id)).toEqual(["other-run"]);
  });

  it("legacy settlement leaves an overlap firing to its reservation", async () => {
    const { first, crons, cron, now } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(crons[0].claimForRevision(cron, next(cron), claim("reserved"))).toMatchObject({ claimed: true });
    now.at += 60 * 60_000;
    crons[1].settleUnsettled(now.at - 10 * 60_000);
    expect(firings(first)).toEqual([expect.objectContaining({ state: "claimed", reserved_run_id: "reserved" })]);
    expect(crons[0].get(cron.id)?.lastSkippedAt).toBeNull();
    // A settle naming another run cannot take the reserved firing; its own run can.
    crons[1].settle(cron.id, cron.nextRunAt!, { runId: "someone-else" });
    expect(first.sqlite.prepare("SELECT state, run_id FROM studio_cron_firings").get()).toEqual({ state: "claimed", run_id: null });
    expect(crons[0].get(cron.id)?.lastRunId).toBeNull();
    crons[1].settle(cron.id, cron.nextRunAt!, { runId: "reserved" });
    expect(first.sqlite.prepare("SELECT state, run_id FROM studio_cron_firings").get()).toEqual({ state: "started", run_id: "reserved" });
    expect(crons[0].get(cron.id)?.lastRunId).toBe("reserved");
  });

  it("a firing record names all three revision columns or none", async () => {
    const { first, cron } = await twoRuntimes();
    const insert = (values: [string | null, number | null, string | null], at: string) => first.sqlite.prepare(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, state, created_at, owner_runtime, admitted_generation, reserved_run_id)
      VALUES (?, ?, 'k', 'claimed', ?, ?, ?, ?)`).run(cron.id, at, at, ...values);
    expect(() => insert([key(1), null, null], "2026-11-19T00:00:00.000Z")).toThrow(/partial revision cron claim/);
    expect(() => insert([null, 1, "run"], "2026-11-19T00:01:00.000Z")).toThrow(/partial revision cron claim/);
    expect(() => first.sqlite.prepare("UPDATE studio_cron_firings SET reserved_run_id = 'x'").run()).not.toThrow(); // no rows
    insert([key(1), 1, "run"], "2026-11-19T00:02:00.000Z");
    expect(() => first.sqlite.prepare("UPDATE studio_cron_firings SET reserved_run_id = NULL").run()).toThrow(/partial revision cron claim/);
  });

  it("flag OFF: fenced claims and skips refuse, and the legacy claim is unchanged", async () => {
    const { first, crons, cron } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(() => crons[0].claimForRevision(cron, next(cron), claim("off"))).toThrow("Revision overlap is not enabled");
    expect(() => crons[0].skipMissed(cron, Date.parse(cron.nextRunAt!) + 5 * 60_000, { runtime: runtime(1), admittedGeneration: 1 })).toThrow("Revision overlap is not enabled");
    expect(crons[0].get(cron.id)?.nextRunAt).toBe(cron.nextRunAt);
    expect(crons[0].claim(cron, next(cron))).toMatchObject({ scheduledAt: cron.nextRunAt });
    expect(firings(first)).toEqual([{ cron_id: cron.id, scheduled_at: cron.nextRunAt, state: "claimed", owner_runtime: null, admitted_generation: null, reserved_run_id: null }]);
    expect(work(first)).toEqual([]);
  });
});

// A claim that committed before its scheduler died is dispatched once, from the recorded reservation.
describe("revision cron crash dispatch recovery", () => {
  const DIGEST = "sha256:rev-1";
  const revisionOf = (revision: number, digest = `sha256:rev-${revision}`, generation = revision) => ({ runtime: runtime(revision), revisionDigest: digest, admittedGeneration: () => generation, newRunId: () => `fresh-${revision}` });
  const schedulerOf = (store: StudioCronStore, now: { at: number }, fire: (firing: StudioCronFiring) => Promise<{ runId: string } | { skipped: string }>, revision: ReturnType<typeof revisionOf>) =>
    new StudioCronScheduler({ store, fire, clock: () => now.at, revision });
  /** Revision 1 claims the firing, then revision 2 takes admission: revision 1 drains. */
  async function claimedThenDraining(runId = "run-old") {
    const t = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(t.crons[0].claimForRevision(t.cron, next(t.cron), claim(runId))).toMatchObject({ claimed: true });
    t.second.revisionOwnership.register(runtime(2), 60_000);
    t.second.revisionOwnership.activate(runtime(2), 1, 1);
    return t;
  }

  it("claimed old firing dispatches once during drain after scheduler restart", async () => {
    const { first, crons, cron, now } = await claimedThenDraining();
    const fired: StudioCronFiring[] = [];
    const fire = vi.fn(async (firing: StudioCronFiring) => { fired.push(firing); return { runId: "run-old" }; });
    // The scheduler that claimed it is gone; a new one for the same (now draining) runtime starts.
    const restarted = schedulerOf(crons[0], now, fire, revisionOf(1, DIGEST, 1));
    restarted.tick(); restarted.tick();
    await restarted.idle();
    restarted.tick();
    await restarted.idle();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fired[0]).toMatchObject({ scheduledAt: cron.nextRunAt, idempotencyKey: studioCronIdempotencyKey(cron.id, cron.nextRunAt!), reservedRunId: "run-old" });
    expect(firings(first)).toEqual([expect.objectContaining({ state: "started", reserved_run_id: "run-old" })]);
    expect(crons[0].get(cron.id)?.lastRunId).toBe("run-old");
  });

  it("a firing whose reserved run already exists is settled to it and never dispatched again", async () => {
    const { first, crons, now } = await claimedThenDraining();
    first.sqlite.prepare("INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json) VALUES ('run-old', 'wf', 'running', 1, 't', 'x', 'x', 'x', '{}', '{}', '[]', '[]')").run();
    const fire = vi.fn(async () => ({ runId: "other" }));
    const restarted = schedulerOf(crons[0], now, fire, revisionOf(1, DIGEST, 1));
    restarted.tick();
    await restarted.idle();
    expect(fire).not.toHaveBeenCalled();
    expect(firings(first)).toEqual([expect.objectContaining({ state: "started" })]);
    expect(first.sqlite.prepare("SELECT run_id FROM studio_cron_firings").get()).toEqual({ run_id: "run-old" });
  });

  it("an owner whose lease ended: a peer of the same code dispatches it exactly once", async () => {
    const { first, second, crons, cron, now } = await claimedThenDraining();
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(1));
    const fire = vi.fn(async () => ({ runId: "run-old" }));
    const peer = schedulerOf(crons[1], now, fire, revisionOf(2, DIGEST, 2));
    peer.tick(); peer.tick();
    await peer.idle();
    peer.tick();
    await peer.idle();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(firings(second)).toEqual([expect.objectContaining({ state: "started", owner_runtime: key(2), admitted_generation: 1, reserved_run_id: "run-old" })]);
    expect(work(second)).toEqual([expect.objectContaining({ run_id: "run-old", runtime_identity: key(2), revision_digest: DIGEST })]);
    expect(second.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(key(1))).toEqual({ phase: "revoked" });
    expect(cron.id).toBeTruthy();
  });

  it("(control) a live owner's firing, or another code's, is never taken by a peer", async () => {
    const { second, crons, now } = await claimedThenDraining();
    const fire = vi.fn(async () => ({ runId: "run-old" }));
    schedulerOf(crons[1], now, fire, revisionOf(2, DIGEST, 2)).tick(); // Owner's lease is still live.
    second.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(1));
    const other = schedulerOf(crons[1], now, fire, revisionOf(2, "sha256:other-code", 2));
    other.tick();
    await other.idle();
    expect(fire).not.toHaveBeenCalled();
    expect(firings(second)).toEqual([expect.objectContaining({ state: "claimed", owner_runtime: key(1) })]);
  });

  it("a firing that starts no run ends its reservation", async () => {
    const { first, crons, now } = await claimedThenDraining();
    const restarted = schedulerOf(crons[0], now, async () => ({ skipped: "start_failed" }), revisionOf(1, DIGEST, 1));
    restarted.tick();
    await restarted.idle();
    expect(firings(first)).toEqual([expect.objectContaining({ state: "skipped" })]);
    expect(work(first)).toEqual([expect.objectContaining({ run_id: "run-old", state: "cancelled" })]);
  });

  it("a draining scheduler's tick claims nothing and stops firing; the current one claims and dispatches", async () => {
    const { first, second, crons, cron, now } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    const fire = vi.fn(async (firing: StudioCronFiring) => ({ runId: firing.reservedRunId! }));
    const draining = schedulerOf(crons[0], now, fire, revisionOf(1, DIGEST, 1));
    draining.tick();
    await draining.idle();
    expect(fire).not.toHaveBeenCalled();
    expect(crons[0].get(cron.id)?.nextRunAt).toBe(cron.nextRunAt);
    expect(firings(first)).toEqual([]);
    const current = schedulerOf(crons[1], now, fire, revisionOf(2, "sha256:rev-2", 2));
    current.tick();
    await current.idle();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(firings(second)).toEqual([expect.objectContaining({ state: "started", owner_runtime: key(2), reserved_run_id: "fresh-2" })]);
  });

  it("flag OFF: a scheduler given revision options keeps the legacy claim and recovers nothing", async () => {
    const { first, crons, cron, now } = await claimedThenDraining();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    const fire = vi.fn(async () => ({ runId: "legacy" }));
    now.at = Date.parse(cron.nextRunAt!) + 60_000 + 1_000; // The next time is due.
    const off = schedulerOf(crons[0], now, fire, revisionOf(1, DIGEST, 1));
    off.tick();
    await off.idle();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0]).toEqual([expect.not.objectContaining({ reservedRunId: expect.anything() })]);
    expect(firings(first).map((row) => [row.state, row.reserved_run_id])).toEqual([["claimed", "run-old"], ["started", null]]);
  });

  it("accepted-work accounting counts a cron reservation, and adoption never takes it as a queued run", async () => {
    const { first, second, crons, cron } = await twoRuntimes();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const { acceptedQueuedWork, adoptRevisionQueue } = await import("../store/revision-work.js");
    expect(crons[0].claimForRevision(cron, next(cron), claim("run-c"))).toMatchObject({ claimed: true });
    expect(acceptedQueuedWork(first.sqlite, "dep-1").map((row) => row.runId)).toEqual(["run-c"]);
    expect(JSON.parse(String(work(first)[0]!.request_json))).toMatchObject({ kind: "cron" });
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(1));
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    expect(adoptRevisionQueue(second.sqlite, runtime(2), "sha256:rev-1", { pid: 1, server: "s" })).toEqual([]);
    expect(work(second)).toEqual([expect.objectContaining({ run_id: "run-c", runtime_identity: key(1) })]);
  });
});
