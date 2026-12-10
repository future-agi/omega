// Cross-process thread ownership. Two real StudioDevStore connections on one SQLite file stand in for two
// processes: each has its own process-local admission map, so only the durable reservation can keep them apart.
// Everything is with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); with OMEGA_DEPLOY_REVISION_OVERLAP=0 the process-local admission is unchanged.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread, threadsBeingAdmitted } from "./thread-admission.js";

const work = () => import("../store/revision-work.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-admission-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  return { first: await open(1), second: await open(2) };
}
/** Revision 1 holds generation 1 of dep-1, with the overlap flag on. */
async function admitted(flag = true) {
  const both = await pair();
  both.first.revisionOwnership.register(runtime(1), 60_000);
  both.first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? "1" : "0"); // unset is on now: the off arm names =0
  return both;
}
const held = (store: StudioDevStore) => store.sqlite.prepare("SELECT thread_id, attempt_id FROM studio_thread_admission ORDER BY thread_id").all();
const claim = (threadId: string, attemptId: string, extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", threadId, runId: attemptId, attemptId, runtime: runtime(1), ...extra });

describe("studio_thread_admission schema", () => {
  it("is created with the planned columns and key when a store opens, holding nothing", async () => {
    const { first } = await pair();
    const columns = first.sqlite.prepare("PRAGMA table_info(studio_thread_admission)").all();
    expect(columns.map((column) => column.name)).toEqual(["deployment_id", "thread_id", "run_id", "attempt_id", "runtime_identity"]);
    expect(columns.filter((column) => Number(column.pk) > 0).map((column) => column.name)).toEqual(["deployment_id", "thread_id"]);
    expect(held(first)).toEqual([]);
  });
});

describe("admitOnThread across connections", () => {
  it("two store connections cannot both admit the first run on one idle thread", async () => {
    const { first, second } = await admitted();
    const release = await admitOnThread(first, "thread-1", runtime(1));
    await expect(admitOnThread(second, "thread-1", runtime(1))).rejects.toMatchObject({ code: "thread_busy", status: 409 });
    expect(held(second)).toHaveLength(1);
    release();
  });

  it("frees the thread for the other connection when the holder releases, and a repeated release is harmless", async () => {
    const { first, second } = await admitted();
    const release = await admitOnThread(first, "thread-1", runtime(1));
    release();
    release();
    expect(held(second)).toEqual([]);
    const next = await admitOnThread(second, "thread-1", runtime(1));
    expect(held(first)).toHaveLength(1);
    next();
    expect(held(first)).toEqual([]);
  });

  it("does not make other threads wait or fail", async () => {
    const { first, second } = await admitted();
    const one = await admitOnThread(first, "thread-1", runtime(1));
    const two = await admitOnThread(second, "thread-2", runtime(1));
    expect(held(first).map((row) => row.thread_id)).toEqual(["thread-1", "thread-2"]);
    one();
    two();
  });

  it("leaves no local entry and no reservation behind when the durable reservation is refused", async () => {
    const { first, second } = await admitted();
    const release = await admitOnThread(first, "thread-1", runtime(1));
    await expect(admitOnThread(second, "thread-1", runtime(1))).rejects.toThrow();
    expect(threadsBeingAdmitted(second)).toBe(0);
    release();
    (await admitOnThread(second, "thread-1", runtime(1)))();
  });

  it("refuses a runtime that does not hold the current admission, holding nothing", async () => {
    const { first, second } = await admitted();
    await expect(admitOnThread(second, "thread-1", runtime(2))).rejects.toThrow("Revision ownership lost");
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    await expect(admitOnThread(first, "thread-1", runtime(1))).rejects.toThrow("Revision ownership lost");
    expect(held(first)).toEqual([]);
    expect(threadsBeingAdmitted(first)).toBe(0);
  });

  it("keeps today's process-local admission only, with no durable row, while the flag is off", async () => {
    const { first, second } = await admitted(false);
    const one = await admitOnThread(first, "thread-1", runtime(1));
    const two = await admitOnThread(second, "thread-1", runtime(1));
    expect(held(first)).toEqual([]);
    let third = false;
    const waiting = admitOnThread(first, "thread-1", runtime(1)).then((release) => { third = true; return release; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(third).toBe(false);
    one();
    (await waiting)();
    two();
  });

  it("keeps today's process-local admission when the start has no runtime identity", async () => {
    const { first, second } = await admitted();
    const one = await admitOnThread(first, "thread-1");
    const two = await admitOnThread(second, "thread-1");
    expect(held(first)).toEqual([]);
    one();
    two();
  });
});

describe("reserveThreadAdmission, releaseThreadAdmission and settleRevisionWork", () => {
  it("reports the holder instead of overwriting it, and treats the same attempt as already reserved", async () => {
    const { reserveThreadAdmission } = await work();
    const { first, second } = await admitted();
    expect(reserveThreadAdmission(first.sqlite, claim("thread-1", "attempt-a"))).toEqual({ reserved: true });
    expect(reserveThreadAdmission(second.sqlite, claim("thread-1", "attempt-b"))).toEqual({ reserved: false, runId: "attempt-a", attemptId: "attempt-a" });
    expect(reserveThreadAdmission(second.sqlite, claim("thread-1", "attempt-a"))).toEqual({ reserved: true });
    expect(held(first)).toEqual([{ thread_id: "thread-1", attempt_id: "attempt-a" }]);
  });

  it("releases only by the matching attempt", async () => {
    const { reserveThreadAdmission, releaseThreadAdmission } = await work();
    const { first, second } = await admitted();
    reserveThreadAdmission(first.sqlite, claim("thread-1", "attempt-a"));
    expect(releaseThreadAdmission(second.sqlite, "dep-1", "thread-1", "attempt-b")).toBe(false);
    expect(releaseThreadAdmission(second.sqlite, "dep-2", "thread-1", "attempt-a")).toBe(false);
    expect(held(first)).toHaveLength(1);
    expect(releaseThreadAdmission(second.sqlite, "dep-1", "thread-1", "attempt-a")).toBe(true);
    expect(releaseThreadAdmission(second.sqlite, "dep-1", "thread-1", "attempt-a")).toBe(false);
    expect(held(first)).toEqual([]);
  });

  it("refuses everything while the flag is not 1, and writes nothing", async () => {
    const { reserveThreadAdmission } = await work();
    const { first } = await admitted(false);
    expect(() => reserveThreadAdmission(first.sqlite, claim("thread-1", "attempt-a"))).toThrow("Revision overlap is not enabled");
    expect(held(first)).toEqual([]);
  });

  it("refuses invalid fields without a row", async () => {
    const { reserveThreadAdmission } = await work();
    const { first } = await admitted();
    for (const bad of [{ threadId: "" }, { threadId: "x".repeat(257) }, { attemptId: "" }, { runId: "" }, { deploymentId: "dep-2" }, { threadId: 5 }]) {
      expect(() => reserveThreadAdmission(first.sqlite, claim("thread-1", "attempt-a", bad))).toThrow();
    }
    expect(held(first)).toEqual([]);
  });

  it("settles the work and releases its thread reservation in one transaction, only for the matching attempt", async () => {
    const { reserveRevisionWork, reserveThreadAdmission, settleRevisionWork, readRevisionWork } = await work();
    const { first, second } = await admitted();
    reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId: "run-1", runtime: runtime(1), admittedGeneration: 1, attemptId: "attempt-1",
      threadId: "thread-1", request: { input: "hi" }, revisionDigest: "sha256:abc" });
    reserveThreadAdmission(first.sqlite, claim("thread-1", "attempt-1", { runId: "run-1" }));
    expect(settleRevisionWork(second.sqlite, "run-1", "attempt-other", "terminal", runtime(1))).toBe(false);
    expect(readRevisionWork(second.sqlite, "run-1")).toMatchObject({ state: "queued", terminalAt: null });
    expect(held(second)).toHaveLength(1);
    expect(settleRevisionWork(second.sqlite, "run-1", "attempt-1", "terminal", runtime(1))).toBe(true);
    expect(readRevisionWork(first.sqlite, "run-1")).toMatchObject({ state: "terminal" });
    expect(readRevisionWork(first.sqlite, "run-1")?.terminalAt).toBeGreaterThan(0);
    expect(held(first)).toEqual([]);
    expect(settleRevisionWork(second.sqlite, "run-1", "attempt-1", "cancelled", runtime(1))).toBe(false);
    expect(readRevisionWork(first.sqlite, "run-1")).toMatchObject({ state: "terminal" });
  });

  it("rolls the settle back whole when the thread release cannot be applied", async () => {
    const { reserveRevisionWork, settleRevisionWork, readRevisionWork } = await work();
    const { first } = await admitted();
    reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId: "run-1", runtime: runtime(1), admittedGeneration: 1, attemptId: "attempt-1",
      threadId: "thread-1", request: { input: "hi" }, revisionDigest: "sha256:abc" });
    first.sqlite.exec("CREATE TRIGGER studio_thread_admission_block BEFORE DELETE ON studio_thread_admission BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    first.sqlite.prepare("INSERT INTO studio_thread_admission VALUES ('dep-1', 'thread-1', 'run-1', 'attempt-1', ?)").run(JSON.stringify(runtime(1)));
    expect(() => settleRevisionWork(first.sqlite, "run-1", "attempt-1", "terminal", runtime(1))).toThrow("blocked");
    expect(readRevisionWork(first.sqlite, "run-1")).toMatchObject({ state: "queued", terminalAt: null });
    expect(held(first)).toHaveLength(1);
  });
});
