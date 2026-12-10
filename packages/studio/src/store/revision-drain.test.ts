// Durable drain obligations and sidecar eligibility. Two real SQLite connections on one file; every
// primitive is with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). Each test loads the module itself.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const load = () => import("./revision-drain.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => JSON.stringify(runtime(revision));
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-drain-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  return { first: await open(1), second: await open(2) };
}
/** Revision 1 held generation 1; revision 2 now holds generation 2, so revision 1 is draining. */
async function draining() {
  const both = await pair();
  both.first.revisionOwnership.register(runtime(1), 60_000);
  both.first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return both;
}
function cutover(store: StudioDevStore) {
  store.revisionOwnership.register(runtime(2), 60_000);
  store.revisionOwnership.activate(runtime(2), 1, 1);
}
const AT = "2026-11-19T00:00:00.000Z";
function run(store: StudioDevStore, id: string, status: string, owner: number | null) {
  store.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, owner_attempt, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json, owner_runtime) VALUES (?, 'flow', ?, ?, 1, 'trace', ?, ?, ?, '{}', '{}', '[]', '[]', ?)`)
    .run(id, status, status === "running" ? `attempt-${id}` : null, AT, AT, AT, owner === null ? null : key(owner));
}
const status = (store: StudioDevStore, id: string, value: string) => store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?").run(value, id);
const work = (runId: string, revision = 1, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", runId, runtime: runtime(revision), admittedGeneration: 1, attemptId: `attempt-${runId}`,
  request: { input: "hello" }, revisionDigest: "sha256:one", ...extra
});
const obligation = (kind: string, objectId: string, revision = 1) => ({ deploymentId: "dep-1", runtime: runtime(revision), kind, objectId });

describe("revision drain obligations", () => {
  it("HTTP idle is not drain complete while a detached or resumable run remains", async () => {
    const { readRevisionDrain, recordDrainObligation, settleDrainObligation } = await load();
    const { first, second } = await draining();
    run(first, "run-detached", "running", 1);
    run(first, "run-paused", "interrupted", 1);
    run(first, "run-other", "running", 2);
    cutover(second);
    // No request is open anywhere: only the durable rows say whether revision 1 is done.
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: ["run-detached"], resumable: ["run-paused"] });
    status(first, "run-detached", "succeeded");
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: [], resumable: ["run-paused"] });
    // A resumable run is accounted for only by a settled continuation obligation naming it, never by time.
    recordDrainObligation(first.sqlite, obligation("continuation", "run-paused"));
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, resumable: ["run-paused"],
      obligations: [{ kind: "continuation", objectId: "run-paused" }] });
    expect(settleDrainObligation(second.sqlite, obligation("continuation", "run-paused"))).toBe(true);
    expect(readRevisionDrain(first.sqlite, "dep-1", runtime(1))).toEqual({ complete: true, work: [], runs: [], resumable: [], stranded: [],
      threads: [], tickets: [], stops: [], obligations: [] });
  });

  it("reads the run's status, not only the work row, for accepted work whose row still says queued", async () => {
    const { readRevisionDrain } = await load();
    const { reserveRevisionWork } = await import("./revision-work.js");
    const { first, second } = await draining();
    reserveRevisionWork(first.sqlite, work("run-started"));
    reserveRevisionWork(first.sqlite, work("run-cron", 1, { request: { kind: "cron", cronId: "cron-1" } }));
    run(first, "run-started", "running", 1);
    cutover(second);
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, work: ["run-cron", "run-started"] });
    status(first, "run-started", "succeeded");
    // The work row is still 'queued' (slice 5/10 never moves it), but its run has ended.
    expect(first.sqlite.prepare("SELECT state FROM studio_revision_work WHERE run_id = 'run-started'").get()?.state).toBe("queued");
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, work: ["run-cron"] });
    first.sqlite.prepare("UPDATE studio_revision_work SET state = 'terminal' WHERE run_id = 'run-cron'").run();
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [] });
  });

  it("counts the old runtime's thread, ticket and stop reservations", async () => {
    const { readRevisionDrain } = await load();
    const { reserveRevisionWork, reserveThreadAdmission } = await import("./revision-work.js");
    const { issueAdmissionTicket } = await import("./revision-tickets.js");
    const { enrollStopCancellation } = await import("./revision-control.js");
    const { first, second } = await draining();
    reserveThreadAdmission(first.sqlite, { deploymentId: "dep-1", threadId: "thread-1", runId: "run-t", attemptId: "attempt-t", runtime: runtime(1) });
    issueAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "request-1", runtime: runtime(1), bodyTimeoutMs: 5_000 });
    reserveRevisionWork(first.sqlite, work("run-s"));
    enrollStopCancellation(first.sqlite, { deploymentId: "dep-1", runId: "run-s", attemptId: "attempt-run-s", receiptId: "receipt-1", runtime: runtime(1) });
    first.sqlite.prepare("UPDATE studio_revision_work SET state = 'cancelled' WHERE run_id = 'run-s'").run();
    // Slice 12 refuses a cutover while a ticket is pending: the drain read needs no cutover, only the old runtime's rows.
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], threads: ["thread-1"], tickets: ["request-1"], stops: ["run-s"] });
  });

  it("hands a resumable run with accepted work to its continuation obligation, not to the work list", async () => {
    const { readRevisionDrain, recordDrainObligation, settleDrainObligation } = await load();
    const { reserveRevisionWork } = await import("./revision-work.js");
    const { first, second } = await draining();
    reserveRevisionWork(first.sqlite, work("run-w"));
    run(first, "run-w", "interrupted", 1);
    cutover(second);
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], resumable: ["run-w"] });
    recordDrainObligation(first.sqlite, obligation("continuation", "run-w"));
    settleDrainObligation(first.sqlite, obligation("continuation", "run-w"));
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [], resumable: [] });
  });

  it("does not charge the old runtime with a stop of another runtime's attempt of a run it once accepted", async () => {
    const { readRevisionDrain } = await load();
    const { reserveRevisionWork } = await import("./revision-work.js");
    const { enrollStopCancellation } = await import("./revision-control.js");
    const { first, second } = await draining();
    reserveRevisionWork(first.sqlite, work("run-x"));
    cutover(second);
    run(second, "run-x", "running", 2);
    enrollStopCancellation(second.sqlite, { deploymentId: "dep-1", runId: "run-x", attemptId: "attempt-of-2", receiptId: "receipt-2", runtime: runtime(2) });
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [], stops: [] });
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(2))).toMatchObject({ runs: ["run-x"], stops: ["run-x"] });
  });

  it("counts other code's queued work whose owner died as an explicit stranded obligation", async () => {
    const { readRevisionDrain } = await load();
    const { reserveRevisionWork } = await import("./revision-work.js");
    const { first, second } = await draining();
    reserveRevisionWork(first.sqlite, work("run-orphan", 1, { revisionDigest: "sha256:zero" }));
    first.sqlite.prepare("UPDATE studio_revision_work SET runtime_identity = ? WHERE run_id = 'run-orphan'").run(key(9));
    cutover(second);
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], stranded: ["run-orphan"] });
    // Its owner's live lease would take it over itself: then it is not stranded.
    second.sqlite.prepare(`INSERT INTO studio_runtime_leases VALUES (?, 'dep-1', 1, CAST(unixepoch('subsec') * 1000 AS INTEGER) + 60000, 'draining')`).run(key(9));
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: true, stranded: [] });
  });

  it("persists obligations across connections, settles each exactly once and never moves one back to pending", async () => {
    const { readRevisionDrain, recordDrainObligation, settleDrainObligation } = await load();
    const { first, second } = await draining();
    expect(recordDrainObligation(first.sqlite, obligation("notice", "notice-1"))).toEqual({ recorded: true, state: "pending" });
    expect(recordDrainObligation(second.sqlite, obligation("notice", "notice-1"))).toEqual({ recorded: false, state: "pending" });
    recordDrainObligation(first.sqlite, obligation("cleanup", "handle-1"));
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: false,
      obligations: [{ kind: "notice", objectId: "notice-1" }, { kind: "cleanup", objectId: "handle-1" }] });
    expect(settleDrainObligation(second.sqlite, obligation("notice", "notice-1"))).toBe(true);
    expect(settleDrainObligation(first.sqlite, obligation("notice", "notice-1"))).toBe(false);
    expect(recordDrainObligation(first.sqlite, obligation("notice", "notice-1"))).toEqual({ recorded: false, state: "settled" });
    expect(settleDrainObligation(first.sqlite, obligation("cleanup", "handle-1"))).toBe(true);
    expect(settleDrainObligation(first.sqlite, obligation("cleanup", "never"))).toBe(false);
    expect(readRevisionDrain(second.sqlite, "dep-1", runtime(1))).toMatchObject({ complete: true, obligations: [] });
    for (const bad of [obligation("credential", "x"), obligation("notice", ""), { ...obligation("notice", "x"), deploymentId: "dep-2" }]) {
      expect(() => recordDrainObligation(first.sqlite, bad as never)).toThrow("Invalid drain obligation");
    }
  });
});

describe("revision overlap sidecar eligibility", () => {
  it("unsupported sidecar capability refuses overlap before withdrawal", async () => {
    const { declareRevisionSidecars, revisionOverlapEligibility } = await load();
    const { first, second } = await draining();
    second.revisionOwnership.register(runtime(2), 60_000);
    declareRevisionSidecars(first.sqlite, runtime(1), ["mcp", "trace"]);
    declareRevisionSidecars(second.sqlite, runtime(2), []);
    const before = first.sqlite.prepare("SELECT * FROM studio_admission").all();
    expect(revisionOverlapEligibility(second.sqlite, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
      refusals: [{ identity: key(1), reason: "unqualified", sidecars: ["mcp", "trace"] }] });
    // The refusal is a read: nothing withdrew, revision 1 still holds admission and its active lease.
    expect(first.sqlite.prepare("SELECT * FROM studio_admission").all()).toEqual(before);
    expect(first.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(key(1))?.phase).toBe("active");
  });

  it("refuses an undeclared runtime and an unknown capability, and allows only runtimes whose sidecars all qualify", async () => {
    const { declareRevisionSidecars, revisionOverlapEligibility } = await load();
    const { first, second } = await draining();
    second.revisionOwnership.register(runtime(2), 60_000);
    expect(revisionOverlapEligibility(second.sqlite, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
      refusals: [{ identity: key(1), reason: "undeclared", sidecars: [] }, { identity: key(2), reason: "undeclared", sidecars: [] }] });
    declareRevisionSidecars(first.sqlite, runtime(1), []);
    declareRevisionSidecars(second.sqlite, runtime(2), ["control", "file", "unknown-store"]);
    expect(revisionOverlapEligibility(first.sqlite, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
      refusals: [{ identity: key(2), reason: "unqualified", sidecars: ["control", "file", "unknown-store"] }] });
    expect(revisionOverlapEligibility(first.sqlite, "dep-1", [runtime(1)])).toEqual({ eligible: true });
    // A declaration is fixed for its incarnation: it is never narrowed afterwards.
    expect(() => declareRevisionSidecars(second.sqlite, runtime(2), [])).toThrow("Revision sidecars already declared");
    declareRevisionSidecars(second.sqlite, runtime(2), ["file", "control", "unknown-store"]);
    // Only a runtime holding a live lease declares.
    expect(() => declareRevisionSidecars(first.sqlite, runtime(3), [])).toThrow("Revision ownership lost");
  });
});

describe("=0 (flag off)", () => {
  it("creates the tables with the planned columns and refuses every primitive, writing nothing", async () => {
    const drain = await load();
    const { first } = await pair();
    first.revisionOwnership.register(runtime(1), 60_000);
    first.revisionOwnership.activate(runtime(1), 0, 1);
    expect(first.sqlite.prepare("PRAGMA table_info(studio_revision_obligations)").all().map((column) => column.name))
      .toEqual(["deployment_id", "runtime_identity", "kind", "object_id", "state"]);
    for (const value of ["0", "false", "off"]) {
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", value);
      expect(() => drain.recordDrainObligation(first.sqlite, obligation("notice", "n"))).toThrow("Revision overlap is not enabled");
      expect(() => drain.settleDrainObligation(first.sqlite, obligation("notice", "n"))).toThrow("Revision overlap is not enabled");
      expect(() => drain.readRevisionDrain(first.sqlite, "dep-1", runtime(1))).toThrow("Revision overlap is not enabled");
      expect(() => drain.declareRevisionSidecars(first.sqlite, runtime(1), [])).toThrow("Revision overlap is not enabled");
      expect(() => drain.revisionOverlapEligibility(first.sqlite, "dep-1", [runtime(1)])).toThrow("Revision overlap is not enabled");
    }
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_obligations").get()?.n).toBe(0);
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_sidecars").get()?.n).toBe(0);
  });
});
