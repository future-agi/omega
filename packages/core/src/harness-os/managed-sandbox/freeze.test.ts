/**
 * The `frozen` state (sandbox plan W0-CORE). Runs on the REAL local provider, a REAL artifact store
 * and REAL JSONL / SQLite state; only the freeze capability itself is a test double ({@link HostFreezer}),
 * because the local provider has no cgroup. The double refuses every exec into a frozen workspace, so a
 * test fails if Core ever lets work reach one. The live cgroup freeze is `freeze-live.docker.test.ts`.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "../../harness-os-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxSqliteStateStore,
  isManagedSandboxRecord,
  supportsWorkspaceFreeze,
  type ManagedSandbox,
  type ManagedSandboxRecord
} from "./index.js";

const NODE = process.execPath;
const write = (file: string, text: string) => ({ command: NODE, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)})`] });
const read = (file: string) => ({ command: NODE, args: ["-e", `process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}, 'utf8'))`] });

/** Host-side freeze state, shared across "restarts" the way a dockerd with live-restore keeps it. */
interface HostFreezer {
  readonly frozen: Set<string>;
  readonly calls: string[];
  failFreeze: boolean;
  failThaw: boolean;
  /** Runs inside freezeWorkspace / unfreezeWorkspace before the state changes. */
  probe?: (verb: "freeze" | "thaw", workspace: SandboxWorkspace) => void | Promise<void>;
}

function hostFreezer(): HostFreezer {
  return { frozen: new Set(), calls: [], failFreeze: false, failThaw: false };
}

/** The local provider plus the freeze capability; any exec into a frozen workspace throws. */
function freezable(base: SandboxProvider, host: HostFreezer): SandboxProvider {
  const refuseFrozen = (workspace: SandboxWorkspace, verb: string): void => {
    if (host.frozen.has(workspace.id)) throw new Error(`${verb} reached a frozen workspace`);
  };
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "supportsWorkspaceFreeze") return true;
      if (prop === "freezeWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          host.calls.push(`freeze:${workspace.id}`);
          await host.probe?.("freeze", workspace);
          if (host.failFreeze) throw new Error("cgroup freeze refused");
          host.frozen.add(workspace.id);
        };
      }
      if (prop === "unfreezeWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          host.calls.push(`thaw:${workspace.id}`);
          await host.probe?.("thaw", workspace);
          if (host.failThaw) throw new Error("cgroup thaw refused");
          host.frozen.delete(workspace.id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "exec" || prop === "execWithSensitiveEnv" || prop === "startService" || prop === "serviceLogs") {
        return (workspace: SandboxWorkspace, ...rest: unknown[]) => {
          refuseFrozen(workspace, String(prop));
          return (value as (...args: unknown[]) => unknown).call(target, workspace, ...rest);
        };
      }
      return value.bind(target);
    }
  }) as SandboxProvider;
}

describe("managed sandbox: the frozen state", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let artifacts: ArtifactFS;
  let host: HostFreezer;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-freeze-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-freeze-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-freeze-root-"));
    artifacts = createArtifactFs({ root: artifactRoot });
    host = hostFreezer();
  });

  afterEach(async () => {
    for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
  });

  const runtime = (tenantId = "tenant-a", withFreeze = true, nowIso?: () => string): ManagedSandbox => {
    const local = createLocalSandboxProvider({ baseDir });
    return createManagedSandbox({
      provider: withFreeze ? freezable(local, host) : local,
      artifacts,
      rootDir: managedRoot,
      tenantId,
      ...(nowIso !== undefined ? { nowIso } : {})
    });
  };

  /** The record as it is ON DISK right now (the last registry line for the id), not in memory. */
  const durableState = (tenantId: string, id: string): string | undefined => {
    const lines = readFileSync(path.join(managedRoot, "registry.jsonl"), "utf8").trim().split("\n");
    const mine = lines.map((line) => JSON.parse(line) as ManagedSandboxRecord).filter((r) => r.id === id && r.tenantId === tenantId);
    return mine.at(-1)?.state;
  };

  it("freezes in memory, refuses work with `frozen` before the provider, and unfreezes the same workspace", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "s1" });
    await m.exec("s1", write("counter.txt", "41"));

    const frozen = await m.freeze("s1");
    expect(frozen).toMatchObject({ state: "frozen", generation: 1, workspace: { id: allocated.workspace!.id } });
    expect(frozen.frozenAt).toBeDefined();
    expect(host.frozen.has(allocated.workspace!.id)).toBe(true);
    expect(await m.freeze("s1")).toEqual(frozen); // idempotent, no second provider call
    expect(host.calls.filter((c) => c.startsWith("freeze:"))).toHaveLength(1);

    for (const attempt of [
      () => m.exec("s1", read("counter.txt")),
      () => m.execWithSensitiveEnv("s1", read("counter.txt"), [{ name: "TOKEN", value: "x" }]),
      () => m.startService("s1", { id: "web", command: NODE, argv: ["-e", "setInterval(()=>{},1000)"], ports: [] }),
      () => m.serviceLogs("s1", "web")
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "frozen" });
    }
    expect(m.report("s1").execCount).toBe(1);
    expect(m.touch("s1").state).toBe("frozen"); // activity is still recorded

    const thawed = await m.unfreeze("s1");
    expect(thawed).toMatchObject({ state: "active", generation: 1, workspace: { id: allocated.workspace!.id } });
    expect(thawed.frozenAt).toBeUndefined();
    expect((await m.exec("s1", read("counter.txt"))).stdout).toBe("41");
    expect(await m.unfreeze("s1")).toEqual(thawed); // idempotent on active
  });

  it("writes `frozen` durably before the provider freezes, and thaws before writing `active`", async () => {
    const m = runtime();
    await m.allocate({ id: "order" });
    const seen: string[] = [];
    host.probe = (verb) => {
      seen.push(`${verb}:${durableState("tenant-a", "order")}`);
    };
    await m.freeze("order");
    await m.unfreeze("order");
    expect(seen).toEqual(["freeze:frozen", "thaw:frozen"]);
  });

  it("refuses with `freeze_unsupported` when the provider cannot freeze, leaving the sandbox active", async () => {
    const m = runtime("tenant-a", false);
    await m.allocate({ id: "plain" });
    await expect(m.freeze("plain")).rejects.toMatchObject({ code: "freeze_unsupported" });
    expect(m.get("plain")?.state).toBe("active");
    expect(supportsWorkspaceFreeze(createLocalSandboxProvider({ baseDir }))).toBe(false);
    expect(supportsWorkspaceFreeze(freezable(createLocalSandboxProvider({ baseDir }), host))).toBe(true);
  });

  it("undoes a refused freeze, and stays frozen when it cannot prove the thaw", async () => {
    const m = runtime();
    await m.allocate({ id: "flaky" });
    host.failFreeze = true;
    await expect(m.freeze("flaky")).rejects.toMatchObject({ code: "freeze_failed" });
    expect(m.get("flaky")?.state).toBe("active");
    expect(host.calls.at(-1)).toMatch(/^thaw:/); // the half-done freeze was thawed first
    expect((await m.exec("flaky", { command: NODE, args: ["-e", "process.exit(0)"] })).exitCode).toBe(0);

    host.failThaw = true;
    await expect(m.freeze("flaky")).rejects.toMatchObject({ code: "freeze_failed" });
    expect(m.get("flaky")?.state).toBe("frozen"); // fail closed: work stays refused

    await expect(m.unfreeze("flaky")).rejects.toMatchObject({ code: "freeze_failed" });
    expect(m.get("flaky")?.state).toBe("frozen");
    host.failThaw = false;
    host.failFreeze = false;
    expect((await m.unfreeze("flaky")).state).toBe("active");
  });

  it("refuses to freeze or unfreeze from the wrong state with typed codes", async () => {
    const m = runtime();
    await m.allocate({ id: "w" });
    await expect(m.unfreeze("ghost")).rejects.toMatchObject({ code: "not_found" });
    await m.hibernate("w");
    await expect(m.freeze("w")).rejects.toMatchObject({ code: "not_active" });
    await expect(m.unfreeze("w")).rejects.toMatchObject({ code: "not_active" });
    await m.destroy("w");
    await expect(m.freeze("w")).rejects.toMatchObject({ code: "not_active" });
  });

  it("snapshots, hibernates and destroys a frozen sandbox; resume replays its files", async () => {
    const m = runtime();
    await m.allocate({ id: "park", spec: { files: { "notes.txt": "kept" } } });
    await m.freeze("park");
    const ref = await m.snapshot("park");
    expect(m.get("park")).toMatchObject({ state: "frozen", snapshotRef: { id: ref.id } });

    const parked = await m.hibernate("park");
    expect(parked.state).toBe("hibernated");
    expect(parked.frozenAt).toBeUndefined();
    const resumed = await m.resume("park");
    expect(resumed.state).toBe("active");
    expect((await m.exec("park", read("notes.txt"))).stdout).toBe("kept");

    await m.allocate({ id: "gone" });
    const frozen = await m.freeze("gone");
    const destroyed = await m.destroy("gone");
    expect(destroyed).toMatchObject({ state: "destroyed" });
    expect(destroyed.pendingCleanup).toBeUndefined();
    expect(destroyed.frozenAt).toBeUndefined();
    await expect(rm(frozen.workspace!.rootDir, { recursive: false })).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("ensureActive thaws a frozen sandbox and reports the wake", async () => {
    const m = runtime();
    await m.allocate({ id: "wake" });
    await m.freeze("wake");
    const woken = await m.ensureActive("wake", { now: "2099-01-01T00:00:00.000Z" });
    expect(woken).toMatchObject({ resumed: true, record: { state: "active", lastActivityAt: "2099-01-01T00:00:00.000Z" } });
    expect((await m.ensureActive("wake")).resumed).toBe(false);
  });

  it("the idle sweep treats frozen and freezing sandboxes as busy and never hibernates them", async () => {
    let epoch = Date.parse("2026-10-19T08:00:00.000Z");
    const now = (): string => new Date(epoch).toISOString();
    const m = runtime("tenant-a", true, now);
    for (const id of ["aa", "bb", "cc", "dd"]) await m.allocate({ id });
    await m.freeze("cc");
    epoch += 10 * 60_000;

    // "dd": a freeze is queued behind a slow exec, so the sweep sees a transition in flight.
    const slow = m.exec("dd", { command: NODE, args: ["-e", "setTimeout(()=>{},400)"] });
    const queuedFreeze = m.freeze("dd");
    // "bb": the sweep selects it while still active, and a freeze lands while the sweep is busy
    // hibernating "aa". Whichever wins the fence, the sweep must decline it as `frozen`.
    const sweep = m.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    await m.freeze("bb");
    const report = await sweep;
    await slow;
    await queuedFreeze;

    expect(report.hibernated).toEqual(["aa"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "bb", reason: "frozen" },
        { id: "cc", reason: "frozen" },
        { id: "dd", reason: "frozen" }
      ])
    );
    expect(report.skipped).toHaveLength(3);
    for (const id of ["bb", "cc", "dd"]) expect(m.get(id)?.state).toBe("frozen");
  });

  it("fences a frozen binding on restart and recovers it back to frozen, re-asserting the freeze", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "survivor" });
    await m.exec("survivor", write("memory.txt", "counter=7"));
    await m.freeze("survivor");

    const rebooted = runtime();
    expect(rebooted.get("survivor")).toMatchObject({ state: "recovery_required", pendingCleanup: { id: allocated.workspace!.id } });
    expect(rebooted.get("survivor")?.frozenAt).toBeDefined();
    await expect(rebooted.unfreeze("survivor")).rejects.toMatchObject({ code: "recovery_required" });

    host.calls.length = 0;
    const recovered = await rebooted.recover("survivor", { approvedBaseDir: baseDir });
    expect(recovered).toMatchObject({ state: "frozen", generation: 1, workspace: { id: allocated.workspace!.id } });
    expect(host.calls).toEqual([`freeze:${allocated.workspace!.id}`]);
    await expect(rebooted.exec("survivor", read("memory.txt"))).rejects.toMatchObject({ code: "frozen" });
    expect((await rebooted.unfreeze("survivor")).state).toBe("active");
    expect((await rebooted.exec("survivor", read("memory.txt"))).stdout).toBe("counter=7");
  });

  it("recover thaws an active binding a crash left frozen, and refuses a frozen one without the capability", async () => {
    const m = runtime();
    const active = await m.allocate({ id: "was-active" });
    await m.allocate({ id: "was-frozen" });
    await m.freeze("was-frozen");
    host.frozen.add(active.workspace!.id); // a host-side freeze the crashed process never released

    const withoutFreeze = runtime("tenant-a", false);
    await expect(withoutFreeze.recover("was-frozen", { approvedBaseDir: baseDir })).rejects.toMatchObject({
      code: "recovery_unsupported"
    });
    expect(withoutFreeze.get("was-frozen")?.state).toBe("recovery_required");

    const rebooted = runtime();
    host.failThaw = true;
    await expect(rebooted.recover("was-active", { approvedBaseDir: baseDir })).rejects.toMatchObject({ code: "recovery_failed" });
    expect(rebooted.get("was-active")?.state).toBe("recovery_required");
    host.failThaw = false;
    expect((await rebooted.recover("was-active", { approvedBaseDir: baseDir })).state).toBe("active");
    expect(host.frozen.has(active.workspace!.id)).toBe(false);
    expect((await rebooted.exec("was-active", { command: NODE, args: ["-e", "process.exit(0)"] })).exitCode).toBe(0);
  });

  it("keeps two tenants' freezes apart", async () => {
    const a = runtime("tenant-a");
    const b = runtime("tenant-b");
    await a.allocate({ id: "shared" });
    await b.allocate({ id: "shared" });
    await a.freeze("shared");
    expect(b.get("shared")?.state).toBe("active");
    expect((await b.exec("shared", { command: NODE, args: ["-e", "process.stdout.write('b')"] })).stdout).toBe("b");
    expect(await b.unfreeze("shared")).toMatchObject({ state: "active" });
    expect(a.get("shared")?.state).toBe("frozen");
    expect(durableState("tenant-a", "shared")).toBe("frozen");
    expect(durableState("tenant-b", "shared")).toBe("active");
  });

  it("validates persisted frozen records and round-trips them through SQLite", async () => {
    const m = runtime();
    await m.allocate({ id: "v" });
    const frozen = await m.freeze("v");
    expect(isManagedSandboxRecord(frozen)).toBe(true);
    const { frozenAt: _frozenAt, ...withoutFrozenAt } = frozen;
    expect(isManagedSandboxRecord(withoutFrozenAt)).toBe(false);
    const { workspace: _workspace, ...withoutWorkspace } = frozen;
    expect(isManagedSandboxRecord(withoutWorkspace)).toBe(false);
    expect(isManagedSandboxRecord({ ...frozen, pendingCleanup: frozen.workspace })).toBe(false);
    expect(isManagedSandboxRecord({ ...frozen, state: "active" })).toBe(false); // only frozen/fenced carry frozenAt
    expect(isManagedSandboxRecord({ ...withoutWorkspace, state: "recovery_required", pendingCleanup: frozen.workspace })).toBe(true);

    const databasePath = path.join(managedRoot, "state.sqlite");
    const store = createManagedSandboxSqliteStateStore({ databasePath, tenantId: "tenant-a" });
    store.registry.upsert(frozen);
    store.close?.();
    const again = createManagedSandboxSqliteStateStore({ databasePath, tenantId: "tenant-a" });
    expect(again.registry.get("v")).toEqual(frozen);
    again.close?.();
  });
});
