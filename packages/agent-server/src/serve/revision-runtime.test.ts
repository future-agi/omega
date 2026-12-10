// Row 41 / S5a: real server/store tests; execute on the cloud rig only.
// The BASE driver intentionally passes an extra option to the existing eager API.
// It collects without the new helper and fails on missing ownership/renewal, not imports.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteWorkflowRunStore } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "managed-bootstrap-fixture";
type Runtime = Parameters<StudioDevStore["revisionOwnership"]["register"]>[0];
type ManagedOptions = AgentServerOptions & {
  readonly managedRuntime?: { readonly expectedAdmissionGeneration: number; readonly leaseMs?: number };
};
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function directory() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "managed-runtime-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "studio.sqlite");
}
async function observe(location: string) {
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  return store;
}
function options(storePath: string, generation = 0, leaseMs = 30_000): ManagedOptions {
  return {
    projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0, token: mintServeToken(), graceMs: 8_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1" },
    managedRuntime: { expectedAdmissionGeneration: generation, leaseMs }
  };
}
async function boot(config: ManagedOptions) {
  const handle = await startAgentServer(config);
  cleanups.push(() => handle.close());
  return { handle, client: new StudioClient({ baseUrl: handle.url, token: config.token }) };
}
function admission(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
}
function lease(store: StudioDevStore, runtime: Runtime) {
  return store.sqlite.prepare("SELECT sequence, phase, expires_at FROM studio_runtime_leases WHERE identity = ?")
    .get(JSON.stringify(runtime));
}
function seed(store: StudioDevStore) {
  const runtime = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "other-process", incarnation: "other-boot" };
  store.revisionOwnership.register(runtime, 300_000);
  store.revisionOwnership.activate(runtime, 0, 1);
  return runtime;
}

describe("managed revision runtime lifecycle", () => {
  it("managed bootstrap registers and binds its own boot incarnation before accepting a run", async () => {
    const location = await directory(); // No pre-opened store or parent-created admission on cold bootstrap.
    const { handle, client } = await boot(options(location));
    const peer = await observe(location);
    const runtime = peer.revisionOwnership.activeRuntime(DEPLOYMENT, 1);
    expect(runtime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1, runtimeId: expect.any(String), incarnation: expect.any(String) });
    expect(admission(peer)?.generation).toBe(1);
    expect(lease(peer, runtime!)?.phase).toBe("active");
    const started = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(peer.index.get(started.id)?.owner?.runtime).toEqual(runtime);
    await handle.close();
    expect((await peer.runs.get(started.id))?.run.status).toBe("succeeded");
    expect(lease(peer, runtime!)?.phase).toBe("revoked");
  });

  it("a second boot cannot adopt another process's active runtime by matching revision", async () => {
    const location = await directory();
    const peer = await observe(location);
    const other = seed(peer);
    let error: unknown;
    try { await boot(options(location, 0)); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error); // BASE instead serves using other-process/other-boot.
    expect(admission(peer)).toMatchObject({ generation: 1, identity: JSON.stringify(other) });
    expect(lease(peer, other)?.phase).toBe("active");
    expect(peer.sqlite.prepare("SELECT identity FROM studio_runtime_leases WHERE phase = 'prepared'").all()).toEqual([]);

    const next = await boot(options(location, 1));
    const firstBoot = peer.revisionOwnership.activeRuntime(DEPLOYMENT, 1)!;
    expect(firstBoot.runtimeId).not.toBe(other.runtimeId);
    expect(firstBoot.incarnation).not.toBe(other.incarnation);
    const started = await next.client.run({ entry: "wait", input: {} }, { background: true });
    expect(peer.index.get(started.id)?.owner?.runtime).toEqual(firstBoot);
    await next.handle.close();
    const restarted = await boot(options(location, 2));
    const secondBoot = peer.revisionOwnership.activeRuntime(DEPLOYMENT, 1)!;
    expect(secondBoot.runtimeId).not.toBe(firstBoot.runtimeId);
    expect(secondBoot.incarnation).not.toBe(firstBoot.incarnation);
    expect(admission(peer)?.generation).toBe(3);
    await restarted.handle.close();
  });

  it("managed runtime renews through drain and does not revoke before completion persistence", async () => {
    const location = await directory();
    const peer = await observe(location);
    seed(peer); // BASE binds this existing incarnation but never renews or revokes it.
    const enteredSave = deferred();
    const releaseSave = deferred();
    const save = SqliteWorkflowRunStore.prototype.save;
    const saveIfOwned = SqliteWorkflowRunStore.prototype.saveIfOwned;
    vi.spyOn(SqliteWorkflowRunStore.prototype, "save").mockImplementation(async function (this: SqliteWorkflowRunStore, ...args) {
      enteredSave.resolve();
      await releaseSave.promise;
      return save.apply(this, args);
    });
    vi.spyOn(SqliteWorkflowRunStore.prototype, "saveIfOwned").mockImplementation(async function (this: SqliteWorkflowRunStore, ...args) {
      enteredSave.resolve();
      await releaseSave.promise;
      return saveIfOwned.apply(this, args);
    });
    let closing: Promise<unknown> | undefined;
    try {
      const { handle, client } = await boot(options(location, 1, 1_000));
      const runtime = peer.revisionOwnership.activeRuntime(DEPLOYMENT, 1)!;
      const started = await client.run({ entry: "wait", input: {} }, { background: true });
      expect(peer.index.get(started.id)?.owner?.runtime).toEqual(runtime);
      // A real admission change makes this lease draining while its accepted attempt stays owned.
      const successor = { deploymentId: DEPLOYMENT, revision: 2, runtimeId: "successor", incarnation: "successor-boot" };
      peer.revisionOwnership.register(successor, 300_000);
      peer.revisionOwnership.activate(successor, Number(admission(peer)!.generation), 1);
      const drained = handle.drain();
      expect((await fetch(`${handle.url}/health`)).status).toBe(503);
      await enteredSave.promise;
      await drained;
      expect(peer.index.get(started.id)?.status).toBe("running");
      expect(await peer.runs.get(started.id)).toBeUndefined();
      const sequence = Number(lease(peer, runtime)!.sequence);
      // Four renewals span more than the 1 s lease while final core persistence is held.
      await expect.poll(() => Number(lease(peer, runtime)?.sequence), { timeout: 3_000, interval: 25 }).toBeGreaterThanOrEqual(sequence + 4);
      expect(lease(peer, runtime)?.phase).toBe("draining");
      expect(Number(lease(peer, runtime)?.expires_at)).toBeGreaterThan(Date.now());
      let closed = false;
      const beforeClose = Number(lease(peer, runtime)!.sequence);
      closing = handle.close().finally(() => { closed = true; });
      void closing.catch(() => undefined);
      await expect.poll(() => Number(lease(peer, runtime)?.sequence), { timeout: 1_000, interval: 25 }).toBeGreaterThan(beforeClose);
      expect(closed).toBe(false);
      expect(lease(peer, runtime)?.phase).toBe("draining");
      releaseSave.resolve();
      await closing;
      expect((await peer.runs.get(started.id))?.run.status).toBe("succeeded");
      expect(peer.index.get(started.id)?.status).toBe("succeeded");
      expect(lease(peer, runtime)?.phase).toBe("revoked");
      expect(lease(peer, successor)?.phase).toBe("active");
    } finally {
      releaseSave.resolve();
      await closing;
    }
  });

  it("keeps legacy startup unchanged and ignores an inherited managed option", async () => {
    const location = await directory();
    const config = options(location);
    delete (config as { managedRuntime?: unknown }).managedRuntime;
    Object.setPrototypeOf(config, { get managedRuntime() { throw new Error("Inherited option was read"); } });
    const { handle, client } = await boot(config);
    const run = await client.run({ entry: "greet", input: "legacy" });
    expect(run.status).toBe("succeeded");
    await handle.close();
    const peer = await observe(location);
    expect(admission(peer)).toBeUndefined();
    expect(peer.sqlite.prepare("SELECT identity FROM studio_runtime_leases").all()).toEqual([]);
    expect((await peer.runs.get(run.id))?.run.status).toBe("succeeded");
  });
});

// Row 41 R03b: pin every guard behind GET-state standing (read-only; it never activates).
describe("row41 R03b managed runtime standing", () => {
  it("GET-state standing is never current with an expired, revoked or draining lease, a generation mismatch, or after renewal failed", async () => {
    const { createRevisionRuntime } = await import("./revision-runtime.js");
    const store = await observe(await directory());
    const controller = createRevisionRuntime({ name: DEPLOYMENT, revision: 1 }, { expectedAdmissionGeneration: 0, leaseMs: 60_000 });
    cleanups.push(() => controller.stop());
    controller.start(store, () => {}, 0, "k-1");
    const key = JSON.stringify(controller.identity);
    const set = (sql: string) => store.sqlite.prepare(sql).run(key);
    expect(controller.standing()).toBe("current");
    set("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?");
    expect(controller.standing()).toBe("superseded");
    set("UPDATE studio_runtime_leases SET expires_at = 9007199254740000 WHERE identity = ?");
    expect(controller.standing()).toBe("current");
    for (const phase of ["draining", "revoked", "prepared"]) {
      set(`UPDATE studio_runtime_leases SET phase = '${phase}' WHERE identity = ?`);
      expect(controller.standing()).toBe("superseded");
    }
    set("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = ?");
    expect(controller.standing()).toBe("current");
    // Another owner at this boot's committed generation (a raw write past the store guard) is not this boot's election.
    store.sqlite.exec("DROP TRIGGER studio_admission_update;");
    store.sqlite.prepare("UPDATE studio_admission SET identity = ? WHERE deployment_id = ?").run(JSON.stringify({ ...controller.identity, incarnation: "other" }), DEPLOYMENT);
    expect(controller.standing()).toBe("superseded");
    store.sqlite.prepare("UPDATE studio_admission SET identity = ? WHERE deployment_id = ?").run(key, DEPLOYMENT);
    expect(controller.standing()).toBe("current");
    // The same owner at another admission generation is not this boot's committed election.
    store.sqlite.prepare("INSERT INTO studio_admission_ledger VALUES (?, 2, 'k-forged', ?, ?, NULL, NULL)").run(DEPLOYMENT, key, key);
    store.sqlite.prepare("UPDATE studio_admission SET generation = 2 WHERE deployment_id = ?").run(DEPLOYMENT);
    expect(controller.standing()).toBe("superseded");

    // Renewal failure: the lease row still looks active and current, but this boot has lost its renewal CAS.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const other = await observe(await directory());
      const failing = createRevisionRuntime({ name: DEPLOYMENT, revision: 1 }, { expectedAdmissionGeneration: 0, leaseMs: 60_000 });
      cleanups.push(() => failing.stop());
      let lost = 0;
      failing.start(other, () => { lost += 1; }, 0, "k-1");
      other.sqlite.prepare("UPDATE studio_runtime_leases SET sequence = sequence + 10 WHERE identity = ?").run(JSON.stringify(failing.identity));
      vi.advanceTimersByTime(20_001);
      expect(lost).toBe(1);
      expect(other.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(JSON.stringify(failing.identity))?.phase).toBe("active");
      expect(failing.standing()).toBe("superseded");
    } finally { vi.useRealTimers(); }
  });
});
