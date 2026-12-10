// Durable accepted-work schema and atomic reserve. Two real SQLite connections on one file;
// the primitive is with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). Each test loads the module itself.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const load = () => import("./revision-work.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-work-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  return { first: await open(1), second: await open(2) };
}
/** Revision 1 holds generation 1 of dep-1. */
async function admitted() {
  const both = await pair();
  both.first.revisionOwnership.register(runtime(1), 60_000);
  both.first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return both;
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", runId, runtime: runtime(1), admittedGeneration: 1, attemptId: `attempt-${runId}`,
  threadId: "thread-1", request: { input: "hello", options: { n: 1 } }, revisionDigest: "sha256:abc", ...extra
});
const count = (store: StudioDevStore) => Number(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_work").get()?.n);

describe("revision work schema", () => {
  it("is created with the planned columns when a store opens, without any behavior", async () => {
    const { first } = await pair();
    const columns = first.sqlite.prepare("PRAGMA table_info(studio_revision_work)").all().map((column) => column.name);
    expect(columns).toEqual(["deployment_id", "run_id", "runtime_identity", "admitted_generation", "attempt_id", "thread_id",
      "request_json", "revision_digest", "accepted_at", "state", "terminal_at"]);
    expect(count(first)).toBe(0);
  });
});

describe("reserveRevisionWork", () => {
  it("accepted response never precedes durable revision reservation", async () => {
    const { reserveRevisionWork } = await load();
    const { first, second } = await admitted();
    const result = reserveRevisionWork(first.sqlite, input("run-1"));
    // The reservation has returned, so the "accepted" response may now be sent: another connection must already see it.
    const row = second.sqlite.prepare("SELECT * FROM studio_revision_work WHERE run_id = 'run-1'").get();
    expect(result).toMatchObject({ reserved: true });
    expect(row).toMatchObject({ deployment_id: "dep-1", run_id: "run-1", admitted_generation: 1, attempt_id: "attempt-run-1", thread_id: "thread-1", state: "queued", terminal_at: null });
    expect(JSON.parse(String(row?.request_json))).toEqual({ input: "hello", options: { n: 1 } });
    expect(row?.runtime_identity).toBe(JSON.stringify(runtime(1)));
    expect(Number(row?.accepted_at)).toBeGreaterThan(0);
  });

  it("leaves no row, so nothing may be accepted, when admission or the lease is not current", async () => {
    const { reserveRevisionWork } = await load();
    const { first, second } = await admitted();
    expect(() => reserveRevisionWork(first.sqlite, input("stale", { admittedGeneration: 2 }))).toThrow("Revision ownership lost");
    expect(() => reserveRevisionWork(first.sqlite, input("stranger", { runtime: runtime(2) }))).toThrow("Revision ownership lost");
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(() => reserveRevisionWork(first.sqlite, input("expired"))).toThrow("Revision ownership lost");
    expect(count(second)).toBe(0);
  });

  it("two connections cannot reserve one idempotency key twice", async () => {
    const { reserveRevisionWork } = await load();
    const { first, second } = await admitted();
    const one = reserveRevisionWork(first.sqlite, input("run-1"));
    const two = reserveRevisionWork(second.sqlite, input("run-1", { attemptId: "attempt-other", request: { input: "changed" } }));
    expect(one).toMatchObject({ reserved: true });
    expect(two).toEqual({ reserved: false, reason: "duplicate", state: "queued", attemptId: "attempt-run-1" });
    expect(count(first)).toBe(1);
    expect(first.sqlite.prepare("SELECT attempt_id, request_json FROM studio_revision_work").get()).toEqual({
      attempt_id: "attempt-run-1", request_json: JSON.stringify({ input: "hello", options: { n: 1 } }) });
  });

  it("refuses everything while OMEGA_DEPLOY_REVISION_OVERLAP is off (=0, false, off, no, any case or spacing, or an unrecognised value), and writes nothing", async () => {
    const { reserveRevisionWork, revisionOverlapEnabled } = await load();
    const { first } = await admitted();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true); // an unrecognised value logs one value-free line
    for (const value of ["0", "false", "off", "no", " FALSE ", "maybe"]) {
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", value);
      expect(revisionOverlapEnabled()).toBe(false);
      expect(() => reserveRevisionWork(first.sqlite, input("off"))).toThrow("Revision overlap is not enabled");
    }
    expect(count(first)).toBe(0);
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    expect(revisionOverlapEnabled()).toBe(true);
  });

  it("refuses a request that cannot be replayed, and invalid fields, without a row", async () => {
    const { reserveRevisionWork } = await load();
    const { first } = await admitted();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [{ request: cyclic }, { request: { run: () => 1 } }, { request: { big: "x".repeat(1_048_577) } }, { request: undefined },
      { runId: "" }, { runId: "x".repeat(257) }, { attemptId: "" }, { revisionDigest: "" }, { threadId: 5 }, { admittedGeneration: 0 }, { admittedGeneration: 1.5 }]) {
      expect(() => reserveRevisionWork(first.sqlite, input("bad", bad as Record<string, unknown>))).toThrow();
    }
    expect(count(first)).toBe(0);
  });

  it("stores a missing thread as NULL and reads the row back", async () => {
    const { reserveRevisionWork, readRevisionWork } = await load();
    const { first, second } = await admitted();
    const { threadId: _omit, ...withoutThread } = input("run-2");
    reserveRevisionWork(first.sqlite, withoutThread);
    expect(readRevisionWork(second.sqlite, "run-2")).toMatchObject({ runId: "run-2", threadId: null, state: "queued", attemptId: "attempt-run-2", admittedGeneration: 1 });
    expect(readRevisionWork(second.sqlite, "missing")).toBeUndefined();
  });

  it("never lowers or wraps: the row keeps the generation it was admitted under after admission moves on", async () => {
    const { reserveRevisionWork, readRevisionWork } = await load();
    const { first, second } = await admitted();
    reserveRevisionWork(first.sqlite, input("run-1"));
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    expect(() => reserveRevisionWork(first.sqlite, input("run-late"))).toThrow("Revision ownership lost");
    expect(readRevisionWork(second.sqlite, "run-1")?.admittedGeneration).toBe(1);
    expect(readRevisionWork(second.sqlite, "run-late")).toBeUndefined();
  });
});
