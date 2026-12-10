// Row 41 R03: real node:sqlite files and Studio stores; no Docker, host reducer or cloud qualification.
// The module under test loads lazily so each case fails by name before the implementation exists.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import type { RevisionControlRuntime } from "./revision-control.js";

type Snapshot = typeof import("./revision-admission-snapshot.js");
const snapshot = () => import("./revision-admission-snapshot.js") as Promise<Snapshot>;
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const DEPLOYMENT = "snapshot-deployment";
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const boot = (incarnation: string, revision = 1) => ({ deploymentId: DEPLOYMENT, revision, runtimeId: `runtime-${incarnation}`, incarnation });
type Boot = ReturnType<typeof boot>;
const keyOf = (identity: Boot) => JSON.stringify(identity);
const at = "2026-11-18T00:00:00.000Z";
const sentinel = { id: "sentinel", workflowId: "ordinary-flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: "sentinel", createdAt: at,
  startedAt: at, workflow: { id: "ordinary-flow", name: "Ordinary", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: {}, steps: [], checkpoints: [] } as never;
async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r03-snapshot-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}
async function open(file: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: file });
  stores.push(store);
  return store;
}
function close(store: StudioDevStore): void {
  stores.splice(stores.indexOf(store), 1);
  store.close();
}
function elect(store: StudioDevStore, identity: Boot, generation: number, election: Record<string, unknown>): number {
  store.revisionOwnership.register(identity, 60_000);
  return store.revisionOwnership.activate(identity, generation, 1, undefined, election);
}
const volumeOf = (file: string) => { const info = statSync(file); return { dev: info.dev, ino: info.ino }; };
const excluded = (file: string) => ({ kind: "writer-excluded" as const, volume: volumeOf(file) });
const listing = (file: string) => readdirSync(path.dirname(file)).sort();
/** p elected at 1 with k-p, then q's request k-q expects p@1. */
async function predecessor(file: string) {
  const store = await open(file);
  const p = boot("p-i1"), q = boot("q-i1", 2);
  elect(store, p, 0, { operationId: "k-p", expectedOwner: null });
  return { store, p, q, request: { operationId: "k-q", runtime: q, expectedAdmissionGeneration: 1, expectedOwner: p } };
}
/** A real crash: a child commits through SQLite into the WAL with checkpoints disabled, then SIGKILLs itself. */
function crashAfterCommit(file: string, sql: string): void {
  const child = spawnSync(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA wal_autocheckpoint = 0;"); db.exec(process.argv[2]);
    process.kill(process.pid, "SIGKILL");`, file, sql], { encoding: "utf8" });
  expect(child.signal).toBe("SIGKILL");
}

describe("row41 R03 read-only admission snapshot", () => {
  it("Lost acknowledgement and multiple restart edges validate exact anchor; missing/equal-conflicting link rejects", async () => {
    const { foldReceiptChain, observeRevisionAdmission } = await snapshot();
    const file = await location();
    const store = await open(file);
    const i1 = boot("i1"), i2 = boot("i2"), i3 = boot("i3");
    elect(store, i1, 0, { operationId: "k-1", expectedOwner: null, binding: "container-p" });
    // The reply for k-1 is lost; the same container restarts twice under host-issued exact requests.
    elect(store, i2, 1, { operationId: "k-2", expectedOwner: i1, binding: "container-p" });
    elect(store, i3, 2, { operationId: "k-3", expectedOwner: i2, binding: "container-p" });
    const evidence = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    if (!("ledger" in evidence)) throw new Error("expected evidence");
    const stored = { operationId: "k-1", runtime: i1, expectedAdmissionGeneration: 0, expectedOwner: null };
    expect(foldReceiptChain({ request: stored }, evidence.ledger, evidence.admission)).toEqual({
      protocol: 1, phase: "active", operationId: "k-3", runtime: i3, committedAdmissionGeneration: 3 });
    const accepted = { protocol: 1, phase: "active", operationId: "k-2", runtime: i2, committedAdmissionGeneration: 2 } as const;
    expect(foldReceiptChain({ receipt: accepted }, evidence.ledger, evidence.admission).committedAdmissionGeneration).toBe(3);
    const [first, second, third] = evidence.ledger;
    for (const [anchor, edges, admission] of [
      [{ request: { ...stored, expectedAdmissionGeneration: 1 } }, evidence.ledger, evidence.admission],
      [{ request: { ...stored, operationId: "k-other" } }, evidence.ledger, evidence.admission],
      [{ request: { ...stored, runtime: i2 } }, evidence.ledger, evidence.admission],
      [{ receipt: { ...accepted, runtime: i3 } }, evidence.ledger, evidence.admission],
      [{ request: stored }, [first, third], evidence.admission], // missing link
      [{ request: stored }, [first, second, { ...second!, owner: keyOf(boot("intruder")) }, third], evidence.admission], // equal-G conflict
      [{ request: stored }, [first, second, { ...third!, binding: "container-other" }], evidence.admission],
      [{ request: stored }, [first, second, { ...third!, binding: null }], evidence.admission],
      [{ request: stored }, [first, second, { ...third!, owner: keyOf(boot("i3", 2)) }], { ...evidence.admission!, owner: keyOf(boot("i3", 2)) }], // other revision
      [{ request: stored }, [first, second], evidence.admission], // tail is not current admission
      [{ request: stored }, evidence.ledger, null]
    ] as const) {
      expect(() => foldReceiptChain(anchor as never, edges as never, admission as never)).toThrow();
    }
    // An identical duplicate edge is unchanged evidence.
    expect(foldReceiptChain({ request: stored }, [first!, second!, second!, third!], evidence.admission).committedAdmissionGeneration).toBe(3);
  });

  it("Exact dead committed receipt is checkpoint evidence but not serving permission", async () => {
    const { classifyElection, observeRevisionAdmission } = await snapshot();
    const file = await location();
    const { store, q, request } = await predecessor(file);
    expect(elect(store, q, 1, { operationId: "k-q", expectedOwner: request.expectedOwner })).toBe(2);
    const live = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    const receipt = { protocol: 1, phase: "active", operationId: "k-q", runtime: q, committedAdmissionGeneration: 2 };
    expect(classifyElection(live, request, volumeOf(file))).toEqual({ kind: "COMMITTED", receipt, serving: true });
    store.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0"); // fixture: q's lease is dead
    const dead = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    expect(classifyElection(dead, request, volumeOf(file))).toEqual({ kind: "COMMITTED", receipt, serving: false });
    close(store);
    const closed = await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file));
    expect(classifyElection(closed, request, volumeOf(file))).toEqual({ kind: "COMMITTED", receipt, serving: false });
  });

  it("Real store legacy observations are not receipts; quiesced observed floor9 -> new exact CAS10; competing incarnation loses without rebase", async () => {
    const { classifyElection, observeRevisionAdmission } = await snapshot();
    const file = await location();
    const store = await open(file);
    const owners = Array.from({ length: 9 }, (_, index) => boot(`legacy-${index + 1}`));
    owners.forEach((owner, index) => {
      store.revisionOwnership.register(owner, 60_000);
      store.revisionOwnership.activate(owner, index, 1);
    });
    store.sqlite.exec(`DROP TRIGGER studio_admission_ledger_update; DROP TRIGGER studio_admission_ledger_delete;
      DROP TABLE studio_admission_ledger; DROP TABLE studio_admission_floor; DROP TABLE studio_admission_base;
      DROP TABLE IF EXISTS studio_revision_ownership;`); // fixture: as written by a pre-ledger build
    close(store);
    const owner9 = owners[8]!, legacyRequest = { operationId: `restart-${owner9.incarnation}`, runtime: owner9, expectedAdmissionGeneration: 8, expectedOwner: owners[7]! };
    const unmigrated = await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file));
    expect(unmigrated).toMatchObject({ ownership: "legacy", observed: { generation: 9, owner: keyOf(owner9) }, ledger: [] });
    expect(classifyElection(unmigrated, legacyRequest, volumeOf(file))).toMatchObject({ kind: "UNKNOWN" });
    const migrated = await open(file);
    const quiesced = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    expect(quiesced).toMatchObject({ ownership: "ledger", observed: { generation: 9, owner: keyOf(owner9) }, ledger: [] });
    expect(classifyElection(quiesced, legacyRequest, volumeOf(file)).kind).not.toBe("COMMITTED");
    const q = boot("q", 2), competitor = boot("q-competitor", 2);
    migrated.revisionOwnership.register(q, 60_000);
    expect(elect(migrated, competitor, 9, { operationId: "k-competitor", expectedOwner: owner9 })).toBe(10);
    // q's request froze expected owner9@9: it loses, and is not rebased onto the competitor's 10.
    expect(() => migrated.revisionOwnership.activate(q, 9, 1, undefined, { operationId: "k-q", expectedOwner: owner9 })).toThrow();
    expect(() => migrated.revisionOwnership.activate(q, 10, 1, undefined, { operationId: "k-q", expectedOwner: owner9 })).toThrow();
    const after = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    expect(after).toMatchObject({ admission: { generation: 10, owner: keyOf(competitor) },
      ledger: [{ generation: 10, operationId: "k-competitor", expectedOwner: keyOf(owner9) }] });
    // Control: on an identical pre-ledger store, the uncontested exact request at observed owner9@9 commits exactly 10.
    const legacyCopy = await location();
    const seeded = await open(legacyCopy);
    owners.forEach((owner, index) => { seeded.revisionOwnership.register(owner, 60_000); seeded.revisionOwnership.activate(owner, index, 1); });
    seeded.sqlite.exec(`DROP TRIGGER studio_admission_ledger_update; DROP TRIGGER studio_admission_ledger_delete; DROP TABLE studio_admission_ledger;
      DROP TABLE studio_admission_floor; DROP TABLE studio_admission_base; DROP TABLE IF EXISTS studio_revision_ownership;`);
    close(seeded);
    const remigrated = await open(legacyCopy);
    expect(elect(remigrated, q, 9, { operationId: "k-q", expectedOwner: owner9 })).toBe(10);
  });

  it("Snapshot at exact V distinguishes committed captured row vs no-commit after quiescence vs unreadable; TEARDOWN-COMMIT both modes; final legacy observed owner is never a synthetic receipt.", async () => {
    const { classifyElection, observeRevisionAdmission } = await snapshot();
    for (const mode of ["keep", "full"] as const) {
      // Committed: k-q elects 2 and its response is dropped before host C; writers stop.
      const file = await location();
      const { store, p, q, request } = await predecessor(file);
      elect(store, q, 1, { operationId: "k-q", expectedOwner: p });
      close(store);
      const committed = await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file));
      const disposition = classifyElection(committed, request, volumeOf(file));
      expect(disposition).toMatchObject({ kind: "COMMITTED", receipt: { operationId: "k-q", runtime: q, committedAdmissionGeneration: 2 }, serving: false });
      for (const wrong of [{ ...request, expectedAdmissionGeneration: 0 }, { ...request, expectedOwner: boot("other") }, { ...request, runtime: boot("other", 2) }]) {
        expect(classifyElection(committed, wrong, volumeOf(file)).kind).toBe("UNKNOWN");
      }
      expect(classifyElection(committed, request, { ...volumeOf(file), ino: volumeOf(file).ino + 1 }).kind).toBe("UNKNOWN");
      const next = boot(`next-${mode}`, 3);
      if (mode === "keep") {
        // Keep-data: the same V continues from the committed 2.
        const kept = await open(file);
        expect(() => elect(kept, next, 1, { operationId: "k-next", expectedOwner: p })).toThrow();
        expect(kept.revisionOwnership.activate(next, 2, 1, undefined, { operationId: "k-next", expectedOwner: q })).toBe(3);
      } else {
        // Full: the sealed floor 2 bootstraps a new V at 3, never 2.
        const anchor = { deploymentId: DEPLOYMENT, root: "/var/lib/docker", allocation: "volume-2", incarnation: "alloc-2", epoch: 2, floor: 2 };
        const fresh = await open(await location());
        fresh.revisionOwnership.installFloor(anchor, "ticket-next");
        expect(() => elect(fresh, next, 1, { operationId: "k-next", expectedOwner: null, anchor, ticket: "ticket-next" })).toThrow();
        expect(fresh.revisionOwnership.activate(next, 2, 1, undefined, { operationId: "k-next", expectedOwner: null, anchor, ticket: "ticket-next" })).toBe(3);
      }
      // Positive uncommitted control: k-q was never delivered; after quiescence the owner is unchanged p@1.
      const idle = await location();
      const quiet = await predecessor(idle);
      expect(classifyElection(await observeRevisionAdmission(idle, DEPLOYMENT, "live"), quiet.request, volumeOf(idle)).kind).toBe("UNKNOWN");
      close(quiet.store);
      expect(classifyElection(await observeRevisionAdmission(idle, DEPLOYMENT, "closed", excluded(idle)), quiet.request, volumeOf(idle)))
        .toEqual({ kind: "SETTLED_NO_COMMIT", generation: 1, owner: keyOf(quiet.p) });
    }
    // Unreadable exact V.
    const broken = await location();
    writeFileSync(broken, "not a database");
    const unreadable = await observeRevisionAdmission(broken, DEPLOYMENT, "closed", excluded(broken));
    expect(unreadable).toMatchObject({ kind: "UNKNOWN" });
    expect(classifyElection(unreadable, (await predecessor(await location())).request, volumeOf(broken)).kind).toBe("UNKNOWN");
    // Final legacy observed owner: a pre-ledger admission never becomes a receipt.
    const legacy = await location();
    const old = await predecessor(legacy);
    elect(old.store, old.q, 1, {});
    old.store.sqlite.exec(`DROP TRIGGER studio_admission_ledger_update; DROP TRIGGER studio_admission_ledger_delete; DROP TABLE studio_admission_ledger;
      DROP TABLE studio_admission_floor; DROP TABLE studio_admission_base; DROP TABLE IF EXISTS studio_revision_ownership;`);
    close(old.store);
    const observed = await observeRevisionAdmission(legacy, DEPLOYMENT, "closed", excluded(legacy));
    expect(observed).toMatchObject({ ownership: "legacy", observed: { generation: 2, owner: keyOf(old.q) } });
    expect(classifyElection(observed, old.request, volumeOf(legacy)).kind).toBe("UNKNOWN");
  });

  it("ELECTION-NONCOMMIT-KEEP/FULL: WAL-consistent exact-V witness after writer exclusion; no terminal rejection needed. Missing/incomplete ledger, unexplained G, open error or live writer must not classify.", async () => {
    const { classifyElection, observeRevisionAdmission } = await snapshot();
    const file = await location();
    const { store, request } = await predecessor(file);
    // The writer crashes after committing p's lease renewal into the WAL only; k-q never reached the store.
    close(store);
    crashAfterCommit(file, "UPDATE studio_runtime_leases SET sequence = sequence + 1");
    expect(existsSync(`${file}-wal`)).toBe(true);
    const before = { main: readFileSync(file), wal: readFileSync(`${file}-wal`), files: listing(file) };
    const witness = await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file));
    expect(classifyElection(witness, request, volumeOf(file))).toEqual({ kind: "SETTLED_NO_COMMIT", generation: 1, owner: keyOf(request.expectedOwner) });
    expect({ main: readFileSync(file), wal: readFileSync(`${file}-wal`), files: listing(file) }).toEqual(before);
    // Live writer: an identical snapshot taken while writers are not excluded must not classify no-commit.
    const writer = await open(file);
    expect(classifyElection(await observeRevisionAdmission(file, DEPLOYMENT, "live"), request, volumeOf(file)).kind).toBe("UNKNOWN");
    expect(classifyElection(await observeRevisionAdmission(file, DEPLOYMENT, "closed"), request, volumeOf(file)).kind).toBe("UNKNOWN");
    // Missing ledger history and an unexplained G (raw writes bypassing the election transaction).
    writer.sqlite.exec("DROP TRIGGER studio_admission_ledger_delete; DELETE FROM studio_admission_ledger;");
    close(writer);
    expect(classifyElection(await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file)), request, volumeOf(file)).kind).toBe("UNKNOWN");
    const jumped = await location();
    const second = await predecessor(jumped);
    second.store.sqlite.exec("DROP TRIGGER studio_admission_update; UPDATE studio_admission SET generation = 5;"); // a raw jump past the store guard
    close(second.store);
    expect(classifyElection(await observeRevisionAdmission(jumped, DEPLOYMENT, "closed", excluded(jumped)), second.request, volumeOf(jumped)).kind).toBe("UNKNOWN");
    // Open error: the retained V is missing.
    const missing = path.join(path.dirname(jumped), "missing.sqlite");
    expect(await observeRevisionAdmission(missing, DEPLOYMENT, "closed", excluded(jumped))).toMatchObject({ kind: "UNKNOWN" });
    expect(existsSync(missing)).toBe(false);
  });

  it("PRESENT-KEEP/FULL + ORD-PREMARKER: atomic initial marker on positively inspected V, preserve ordinary data; no read-as-empty on corrupt/missing store. Test the DB CAS from a real already-adopted p/i2@8: stale 7 loses. Integrated producer is LIVE-RESTART-THEN-DEPLOY; PRE-Q-REFRESH itself is reducer-only.", async () => {
    const { observeRevisionAdmission, presentUninitialized } = await snapshot();
    const file = await location();
    const ordinary = await open(file);
    ordinary.index.start(sentinel, undefined);
    close(ordinary);
    const inspected = await observeRevisionAdmission(file, DEPLOYMENT, "closed", excluded(file));
    expect(presentUninitialized(inspected)).toBe(true);
    expect(presentUninitialized(await observeRevisionAdmission(file, DEPLOYMENT, "live"))).toBe(false);
    // Same-A initialization on the positively inspected V keeps ordinary rows.
    const anchor = { deploymentId: DEPLOYMENT, root: "/var/lib/docker", allocation: "volume-2", incarnation: "alloc-2", epoch: 3, floor: 7 };
    const managed = await open(file);
    managed.revisionOwnership.installFloor(anchor, "ticket-1");
    const i1 = boot("p-i1"), i2 = boot("p-i2");
    expect(elect(managed, i1, 7, { operationId: "k-i1", expectedOwner: null, anchor, ticket: "ticket-1" })).toBe(8);
    expect(managed.index.get("sentinel")?.status).toBe("running");
    expect(presentUninitialized(await observeRevisionAdmission(file, DEPLOYMENT, "live"))).toBe(false);
    // Already-adopted p/i2@8 (LIVE-RESTART-THEN-DEPLOY's store shape): a stale request at 7 loses the CAS.
    const adopted = await location();
    const restart = await open(adopted);
    restart.revisionOwnership.installFloor({ ...anchor, floor: 6 }, "ticket-1");
    elect(restart, i1, 6, { operationId: "k-i1", expectedOwner: null, anchor: { ...anchor, floor: 6 }, ticket: "ticket-1" });
    expect(elect(restart, i2, 7, { operationId: "k-i2", expectedOwner: i1, binding: "container-p" })).toBe(8);
    const q = boot("q", 2);
    restart.revisionOwnership.register(q, 60_000);
    expect(() => restart.revisionOwnership.activate(q, 7, 1, undefined, { operationId: "k-q", expectedOwner: i1 })).toThrow();
    expect(() => restart.revisionOwnership.activate(q, 7, 1, undefined, { operationId: "k-q", expectedOwner: i2 })).toThrow();
    expect(restart.revisionOwnership.activate(q, 8, 1, undefined, { operationId: "k-q", expectedOwner: i2 })).toBe(9);
    // Corrupt or missing stores are UNKNOWN, never an empty (present-uninitialized) store.
    const corrupt = await location();
    writeFileSync(corrupt, Buffer.alloc(8192, 7));
    const missing = path.join(path.dirname(corrupt), "missing.sqlite");
    for (const target of [corrupt, missing]) {
      const observed = await observeRevisionAdmission(target, DEPLOYMENT, "closed", existsSync(target) ? excluded(target) : excluded(corrupt));
      expect(observed).toMatchObject({ kind: "UNKNOWN" });
      expect(presentUninitialized(observed)).toBe(false);
    }
  });
});

describe("row41 R03 managed preparation", () => {
  it("Implement and exercise managedPreparation in sqlite.ts and dev-store.ts, used by versioned agent-server-revision readiness. Native SQLite real files: clean last close with neither sidecar, live committed WAL-only row during concurrent use, residual committed WAL after crash replayed on isolated copy. Validate schema/owner/ledger atomically; no source mutations/implicit creation, lease or election. Missing retained main, invalid schema, unproven exclusion and corrupt WAL are not an empty result or permission to copy main alone. Preserve existing live-only openCandidate rejection tests for legacy callers.", async () => {
    const prepare = (file: string, mode: "live" | "closed", exclusion?: ReturnType<typeof excluded>) =>
      StudioDevStore.prepareExistingManaged({ location: file, deploymentId: DEPLOYMENT, mode, ...(exclusion === undefined ? {} : { exclusion }) });
    // Clean last close: SQLite removed both sidecars.
    const file = await location();
    const { store, p } = await predecessor(file);
    close(store);
    expect([existsSync(`${file}-wal`), existsSync(`${file}-shm`)]).toEqual([false, false]);
    const cleanFiles = listing(file), cleanMain = readFileSync(file);
    expect(await prepare(file, "closed", excluded(file))).toMatchObject({ mode: "closed", schema: "1", ownership: "ledger",
      admission: { generation: 1, owner: keyOf(p) }, ledger: [{ generation: 1, operationId: "k-p" }], volume: volumeOf(file) });
    await expect(prepare(file, "live")).rejects.toThrow(); // no live opener: never main alone through the live path
    await expect(StudioDevStore.openCandidate({ location: file })).rejects.toThrow(); // legacy live-only contract kept
    expect({ files: listing(file), main: readFileSync(file) }).toEqual({ files: cleanFiles, main: cleanMain });
    // Versioned readiness consumes the same preparation without electing, leasing or serving.
    const revision = prepareAgentServerRevision({ projectPath: FIXTURE, storePath: file, token: "r03-fixture-token", host: "127.0.0.1", port: 0,
      env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1" },
      managedRuntime: { expectedAdmissionGeneration: 1, preparation: { mode: "closed", exclusion: excluded(file) } } } as never);
    try {
      expect((await revision.ready()).prepared).toMatchObject({ admission: { generation: 1, owner: keyOf(p) } });
    } finally { await revision.close(); }
    expect({ files: listing(file), main: readFileSync(file) }).toEqual({ files: cleanFiles, main: cleanMain });
    // Live committed WAL-only row: the latest election is only in the uncheckpointed WAL while the writer stays open.
    const writer = await open(file);
    writer.sqlite.exec("PRAGMA wal_autocheckpoint = 0;");
    const q = boot("q", 2);
    elect(writer, q, 1, { operationId: "k-q", expectedOwner: p });
    const mainOnly = path.join(path.dirname(file), "main-only.sqlite");
    copyFileSync(file, mainOnly);
    const stale = new DatabaseSync(mainOnly, { readOnly: true });
    try { expect(stale.prepare("SELECT generation FROM studio_admission").get()?.generation).toBe(1); } finally { stale.close(); }
    const leases = writer.sqlite.prepare("SELECT * FROM studio_runtime_leases ORDER BY identity").all();
    expect(await prepare(file, "live")).toMatchObject({ mode: "live", admission: { generation: 2, owner: keyOf(q) }, liveLease: true,
      ledger: [{ generation: 1 }, { generation: 2, operationId: "k-q", expectedOwner: keyOf(p) }] });
    await expect(prepare(file, "closed")).rejects.toThrow(/exclusion/); // a live writer without exclusion proof
    expect(writer.sqlite.prepare("SELECT * FROM studio_runtime_leases ORDER BY identity").all()).toEqual(leases);
    close(writer);
    // Residual committed WAL after a crash: replayed only on the isolated private copy.
    const crashed = await location();
    copyFileSync(file, crashed);
    crashAfterCommit(crashed, `BEGIN; INSERT INTO studio_admission_ledger VALUES ('${DEPLOYMENT}', 3, 'k-r', '${keyOf(boot("r", 3))}', '${keyOf(q)}', NULL, NULL);
      UPDATE studio_admission SET generation = 3, identity = '${keyOf(boot("r", 3))}'; COMMIT;`);
    const residue = { files: listing(crashed), main: readFileSync(crashed), wal: readFileSync(`${crashed}-wal`) };
    const mainCopy = path.join(path.dirname(file), "main-copy.sqlite");
    copyFileSync(crashed, mainCopy);
    const older = new DatabaseSync(mainCopy, { readOnly: true });
    try { expect(older.prepare("SELECT generation FROM studio_admission").get()?.generation).toBe(2); } finally { older.close(); }
    expect(await prepare(crashed, "closed", excluded(crashed))).toMatchObject({ admission: { generation: 3 }, ledger: [{}, {}, { generation: 3, operationId: "k-r" }] });
    expect({ files: listing(crashed), main: readFileSync(crashed), wal: readFileSync(`${crashed}-wal`) }).toEqual(residue);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith(`omega-managed-prep-${process.pid}-`))).toEqual([]); // this process's scratch
    // Refusals: none is an empty result or a main-only success.
    const variant = async (name: string, edit: (target: string) => void) => {
      const dir = path.join(path.dirname(crashed), name);
      mkdirSync(dir);
      const target = path.join(dir, "studio.sqlite");
      for (const suffix of ["", "-wal", "-shm"]) if (existsSync(`${crashed}${suffix}`)) copyFileSync(`${crashed}${suffix}`, `${target}${suffix}`);
      edit(target);
      return target;
    };
    const corruptWal = await variant("corrupt-wal", (target) => {
      const wal = readFileSync(`${target}-wal`);
      wal[wal.length - 100] ^= 0xff;
      writeFileSync(`${target}-wal`, wal);
    });
    const tornWal = await variant("torn-wal", (target) => writeFileSync(`${target}-wal`, readFileSync(`${target}-wal`).subarray(0, -7)));
    const hotJournal = await variant("hot-journal", (target) => writeFileSync(`${target}-journal`, "journal"));
    const badSchema = await variant("bad-schema", (target) => {
      const db = new DatabaseSync(target);
      try { db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE studio_meta SET value = '999' WHERE key = 'schema_version';"); }
      finally { db.close(); }
    });
    await expect(prepare(corruptWal, "closed", excluded(corruptWal))).rejects.toThrow(/WAL/);
    await expect(prepare(tornWal, "closed", excluded(tornWal))).rejects.toThrow(/WAL/);
    await expect(prepare(hotJournal, "closed", excluded(hotJournal))).rejects.toThrow(/journal/);
    await expect(prepare(badSchema, "closed", excluded(badSchema))).rejects.toThrow(/schema/);
    await expect(prepare(crashed, "closed", { kind: "writer-excluded", volume: { ...volumeOf(crashed), ino: volumeOf(crashed).ino + 1 } })).rejects.toThrow(/exclusion/);
    const missingMain = await variant("missing-main", (target) => rmSync(target));
    await expect(prepare(missingMain, "closed", excluded(crashed))).rejects.toThrow();
    expect(existsSync(missingMain)).toBe(false);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith(`omega-managed-prep-${process.pid}-`))).toEqual([]); // this process's scratch
  });
});

// Row 41 R03b: lens #4220 repairs. Product writers carry the boot binding and an operation id; unpinned guards get negatives.
function managedBoot(file: string, revision: number, binding: string) {
  const prepared = prepareAgentServerRevision({ projectPath: FIXTURE, storePath: file, token: "r03b-fixture-token", host: "127.0.0.1", port: 0, graceMs: 8_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: String(revision) },
    managedRuntime: { expectedAdmissionGeneration: 0, binding } } as never);
  return prepared;
}
const rows = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT generation, operation_id, binding FROM studio_admission_ledger ORDER BY generation").all().map((row) => ({ ...row })); }
  finally { db.close(); }
};

describe("row41 R03b product ledger writers and guard pins", () => {
  it("A ledger written by prepareAgentServerRevision.activate folds across two restart edges with the boot binding", async () => {
    const { foldReceiptChain, observeRevisionAdmission } = await snapshot();
    const file = await location();
    await open(file); // keeps the live WAL store the legacy readiness path requires
    const runtimes: RevisionControlRuntime[] = [];
    for (const [generation, operationId] of ["k-1", "k-2", "k-3"].entries()) {
      const prepared = managedBoot(file, 1, "container-p");
      try {
        const runtime = (await prepared.ready()).runtime!;
        expect(await prepared.activate({ operationId, runtime, expectedAdmissionGeneration: generation })).toMatchObject({ committedAdmissionGeneration: generation + 1 });
        runtimes.push(runtime);
      } finally { await prepared.close(); }
    }
    expect(rows(file)).toEqual([1, 2, 3].map((generation) => ({ generation, operation_id: `k-${generation}`, binding: "container-p" })));
    const evidence = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    if (!("ledger" in evidence)) throw new Error("expected evidence");
    expect(foldReceiptChain({ request: { operationId: "k-1", runtime: runtimes[0]!, expectedAdmissionGeneration: 0, expectedOwner: null } }, evidence.ledger, evidence.admission))
      .toEqual({ protocol: 1, phase: "active", operationId: "k-3", runtime: runtimes[2], committedAdmissionGeneration: 3 });
  });

  it("Compensation writes a ledger edge with an operation id and the retained boot's binding", async () => {
    const file = await location();
    await open(file);
    const retained = managedBoot(file, 1, "container-a"), candidate = managedBoot(file, 2, "container-b");
    try {
      const a = (await retained.ready()).runtime!;
      await retained.activate({ operationId: "k-a", runtime: a, expectedAdmissionGeneration: 0 });
      const b = (await candidate.ready()).runtime!;
      await candidate.activate({ operationId: "k-b", runtime: b, expectedAdmissionGeneration: 1 });
      expect(await retained.compensate({ operationId: "undo-b", runtime: a, expectedAdmissionGeneration: 2, candidate: b }))
        .toMatchObject({ runtime: a, committedAdmissionGeneration: 3 });
      const edge = rows(file).at(-1);
      expect(edge).toMatchObject({ generation: 3, binding: "container-a" });
      expect(typeof edge?.operation_id).toBe("string");
      expect(rows(file).filter((row) => row.operation_id === edge?.operation_id)).toHaveLength(1);
    } finally { await candidate.close(); await retained.close(); }
  });

  it("Serving needs the current admission owner; a legacy store classifies UNKNOWN even when its admission matches the request", async () => {
    const { classifyElection, observeRevisionAdmission } = await snapshot();
    const file = await location();
    const { store, q, request } = await predecessor(file);
    elect(store, q, 1, { operationId: "k-q", expectedOwner: request.expectedOwner });
    const live = await observeRevisionAdmission(file, DEPLOYMENT, "live");
    if (!("ledger" in live)) throw new Error("expected evidence");
    expect(classifyElection(live, request, volumeOf(file))).toMatchObject({ kind: "COMMITTED", serving: true });
    // Same generation and live lease, but another owner holds admission: the committed receipt is not serving permission.
    const moved = { ...live, admission: { generation: 2, owner: keyOf(boot("other", 2)) } };
    expect(classifyElection(moved, request, volumeOf(file))).toMatchObject({ kind: "COMMITTED", serving: false });
    // A legacy (pre-ledger) store whose observed admission equals the request's expected owner/G is still UNKNOWN.
    const legacy = await location();
    const old = await predecessor(legacy);
    old.store.sqlite.exec(`DROP TRIGGER studio_admission_ledger_update; DROP TRIGGER studio_admission_ledger_delete; DROP TABLE studio_admission_ledger;
      DROP TABLE studio_admission_floor; DROP TABLE studio_admission_base; DROP TABLE IF EXISTS studio_revision_ownership;`);
    close(old.store);
    const observed = await observeRevisionAdmission(legacy, DEPLOYMENT, "closed", excluded(legacy));
    expect(observed).toMatchObject({ ownership: "legacy", admission: { generation: 1, owner: keyOf(old.p) } });
    expect(classifyElection(observed, old.request, volumeOf(legacy))).toMatchObject({ kind: "UNKNOWN" });
  });

  it("Forged chains with a wrong predecessor owner, anchor owner or ticket, or a null operation are rejected", async () => {
    const { foldReceiptChain } = await snapshot();
    const i1 = boot("i1"), i2 = boot("i2"), other = boot("other");
    const edge = (generation: number, owner: Boot, expectedOwner: Boot | null, operationId: string | null, ticket: string | null = null) =>
      ({ generation, operationId, owner: keyOf(owner), expectedOwner: expectedOwner === null ? null : keyOf(expectedOwner), ticket, binding: "container-p" });
    const request = { operationId: "k-1", runtime: i1, expectedAdmissionGeneration: 0, expectedOwner: null };
    const tail = { generation: 2, owner: keyOf(i2) };
    const valid = [edge(1, i1, null, "k-1"), edge(2, i2, i1, "k-2")];
    expect(foldReceiptChain({ request }, valid, tail)).toMatchObject({ operationId: "k-2", committedAdmissionGeneration: 2 }); // control
    expect(() => foldReceiptChain({ request }, [valid[0]!, edge(2, i2, other, "k-2")], tail)).toThrow(/chain/);
    expect(() => foldReceiptChain({ request: { ...request, expectedOwner: other } }, valid, tail)).toThrow(/anchor/);
    expect(() => foldReceiptChain({ request: { ...request, ticket: "ticket-a" } }, [edge(1, i1, null, "k-1", "ticket-b"), valid[1]!], tail)).toThrow(/anchor/);
    expect(() => foldReceiptChain({ request }, [edge(1, i1, null, "k-1", "ticket-a"), valid[1]!], tail)).toThrow(/anchor/);
    expect(() => foldReceiptChain({ request }, [valid[0]!, edge(2, i2, i1, null)], tail)).toThrow(/chain/);
  });
});
