// The admission CAS with control and owner preconditions, and the read-only Core capability/eligibility port.
// Two real SQLite connections on one file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). A cutover (an election that moves admission
// to another revision) commits only while the deployment runs, no other switch's barrier is held and no admission ticket is
// pending, all in the CAS's own IMMEDIATE transaction. The port reports, read-only, whether a switch could commit now.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { writeDeploymentControl } from "./revision-control.js";
import { cancelAdmissionTicket, issueAdmissionTicket } from "./revision-tickets.js";

const port = () => import("./revision-eligibility.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number, suffix = "") => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}${suffix}`, incarnation: `boot-${revision}${suffix}` });
const key = (revision: number, suffix = "") => JSON.stringify(runtime(revision, suffix));

/** Revision 1 holds admission generation 1; `second` is another connection on the same file. */
async function admitted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-overlap-"));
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
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { dir, file, first, second };
}
const admission = (store: StudioDevStore) => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'").get();
const stop = (store: StudioDevStore, mode: "stopped" | "running", expectedVersion: number) =>
  writeDeploymentControl(store.sqlite, { deploymentId: "dep-1", runtime: runtime(1), expectedVersion, mode, actor: "operator" });
/** A candidate of `revision` registers and asks for the cutover from generation 1. */
const cutover = (store: StudioDevStore, revision = 2, suffix = "") => store.revisionOwnership.activate(runtime(revision, suffix), 1, 1, 60_000);

describe("admission CAS with control and owner preconditions", () => {
  it("two candidates racing one generation admit only one", async () => {
    const { first, second } = await admitted();
    const outcomes = [first, second].map((store, index) => {
      try { return cutover(store, 2, index === 0 ? "a" : "b"); } catch (error) { return (error as Error).message; }
    });
    expect(outcomes.filter((outcome) => outcome === 2)).toHaveLength(1);
    expect(admission(second)).toEqual({ generation: 2, identity: key(2, "a") });
    expect(second.sqlite.prepare("SELECT generation FROM studio_admission_ledger WHERE deployment_id = 'dep-1' ORDER BY generation").all()).toEqual([{ generation: 1 }, { generation: 2 }]);
    expect(second.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(key(2, "b"))).toBeUndefined(); // its registration rolled back
  });

  it("stop racing cutover cannot be bypassed", async () => {
    const { first, second } = await admitted();
    expect(stop(first, "stopped", 0)).toEqual({ written: true, version: 1 });
    expect(() => cutover(second)).toThrow(/stopped/);
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
    expect(second.sqlite.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ?").get(key(2))).toBeUndefined();
    expect(stop(first, "running", 1)).toEqual({ written: true, version: 2 });
    expect(cutover(second)).toBe(2);
  });

  it("a held barrier of another switch refuses the cutover; the barrier's own switch passes", async () => {
    const { first, second } = await admitted();
    first.sqlite.prepare("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'other-switch', 7, ?, 'holding', 0)").run(key(1));
    expect(() => cutover(second)).toThrow(/generation/);
    first.sqlite.prepare("UPDATE studio_revision_barrier SET expected_generation = 1").run();
    expect(cutover(second)).toBe(2);
  });

  it("a pending admission ticket refuses the cutover until it is settled", async () => {
    const { first, second } = await admitted();
    expect(issueAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "req-1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true });
    expect(() => cutover(second)).toThrow(/tickets/);
    expect(cancelAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "req-1" })).toBe(true);
    expect(cutover(second)).toBe(2);
  });

  it("pending tickets of an OOM-killed or superseded incarnation are cancelled on restart/cutover and never wedge future deploys (C1273)", async () => {
    const { first, second } = await admitted();
    // In-flight admission tickets under incarnation 1 right before OOM kill.
    expect(issueAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "req-oom-1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true });
    // Container restarts as a new incarnation of the same revision 1 (e.g. Docker restart after OOM).
    expect(second.revisionOwnership.activate(runtime(1, "-restarted"), 1, 1, 60_000)).toBe(2);
    // Cutover to revision 2 discards the superseded dead incarnation's orphaned ticket and succeeds instead of wedging on "tickets".
    expect(second.revisionOwnership.activate(runtime(2), 2, 1, 60_000)).toBe(3);
    expect(first.sqlite.prepare("SELECT state FROM studio_admission_tickets WHERE request_id = 'req-oom-1'").get()?.state).toBe("cancelled");

    // Even if an incarnation dies without restarting and its lease expires, its orphaned pending ticket does not block cutover.
    expect(issueAdmissionTicket(second.sqlite, { deploymentId: "dep-1", requestId: "req-expired-lease", runtime: runtime(2), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true });
    second.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(2));
    expect(first.revisionOwnership.activate(runtime(3), 3, 1, 60_000)).toBe(4);
    expect(first.sqlite.prepare("SELECT state FROM studio_admission_tickets WHERE request_id = 'req-expired-lease'").get()?.state).toBe("cancelled");
  });

  it("(control) a restart of the same revision while stopped still re-elects", async () => {
    const { first, second } = await admitted();
    stop(first, "stopped", 0);
    expect(cutover(second, 1, "restart")).toBe(2);
  });

  it("(control) =0: a stopped deployment's cutover elects as today", async () => {
    const { first, second } = await admitted();
    stop(first, "stopped", 0);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0"); // =0: the legacy election
    expect(cutover(second)).toBe(2);
  });
});

describe("Core capability and eligibility port", () => {
  it("capability is present with the flag on (slice 17) and names the store by a value-free id, never its path", async () => {
    const { revisionCorePort } = await port();
    const { dir, file, first, second } = await admitted();
    const capability = await revisionCorePort(first).capability();
    expect(capability).toEqual({ present: true, store: { kind: "sqlite", id: expect.stringMatching(/^[0-9a-f]{16}$/) } });
    expect(JSON.stringify(capability)).not.toContain(path.basename(dir));
    expect(JSON.stringify(capability)).not.toContain(path.basename(file));
    expect((await revisionCorePort(second).capability()).store).toEqual(capability.store); // the same file from another connection
    const other = await admitted();
    expect((await revisionCorePort(other.first).capability()).store?.id).not.toBe(capability.store?.id);
  });

  it("a postgres store id is a value-free digest of host:port/db, never the URL or password", async () => {
    const { revisionStoreId } = await port();
    const id = revisionStoreId({ kind: "postgres", host: "db.internal", port: 5432, database: "omega" });
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).toBe(revisionStoreId({ kind: "postgres", host: "db.internal", port: 5432, database: "omega" }));
    expect(id).not.toBe(revisionStoreId({ kind: "postgres", host: "db.internal", port: 5433, database: "omega" }));
  });

  it("eligibility(true) returns the authoritative committed generation the CAS reads", async () => {
    const { revisionCorePort } = await port();
    const { first, second } = await admitted();
    expect(await revisionCorePort(first).eligibility("dep-1")).toEqual({ eligible: true, generation: 1 });
    expect(cutover(second)).toBe(2);
    const eligible = await revisionCorePort(first).eligibility("dep-1");
    expect(eligible).toEqual({ eligible: true, generation: 2 });
    expect(second.revisionOwnership.activate(runtime(3), (eligible as { generation: number }).generation, 1, 60_000)).toBe(3);
  });

  it("eligibility reason stopped", async () => {
    const { revisionCorePort } = await port();
    const { first, second } = await admitted();
    stop(first, "stopped", 0);
    expect(await revisionCorePort(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "stopped" });
  });

  it("eligibility reason ownership-lost", async () => {
    const { revisionCorePort } = await port();
    const { first, second } = await admitted();
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(key(1));
    expect(await revisionCorePort(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "ownership-lost" });
  });

  it("eligibility reason generation", async () => {
    const { revisionCorePort } = await port();
    const { first } = await admitted();
    expect(await revisionCorePort(first).eligibility("dep-never-admitted")).toEqual({ eligible: false, reason: "generation" });
    first.sqlite.prepare("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'stale-switch', 7, ?, 'holding', 0)").run(key(1));
    expect(await revisionCorePort(first).eligibility("dep-1")).toEqual({ eligible: false, reason: "generation" });
  });

  it("eligibility reason draining", async () => {
    const { revisionCorePort } = await port();
    const { first, second } = await admitted();
    first.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = ?").run(key(1));
    expect(await revisionCorePort(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "draining" });
  });

  it("eligibility reason unsupported-capability (=0), and capability then names no store", async () => {
    const { revisionCorePort } = await port();
    const { first } = await admitted();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(await revisionCorePort(first).eligibility("dep-1")).toEqual({ eligible: false, reason: "unsupported-capability" });
    expect(await revisionCorePort(first).capability()).toEqual({ present: false });
  });

  it("eligibility reason no-store", async () => {
    const { revisionCorePort } = await port();
    const memory = await StudioDevStore.open({ location: ":memory:" });
    stores.push(memory);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(await revisionCorePort(memory).eligibility("dep-1")).toEqual({ eligible: false, reason: "no-store" });
    expect(await revisionCorePort(memory).capability()).toEqual({ present: false });
  });
});
