/**
 * The `paused` state (fisbx-corepause, memory-pause prerequisite 1): a sandbox whose execution is
 * stopped WITHOUT releasing its workspace. Same workspace id, same rootDir, nothing captured, no
 * pendingCleanup; `resume` (and `ensureActive`) reuse that SAME workspace. Runs on the REAL local
 * provider (which has the pause capability), a REAL artifact store and REAL JSONL / SQLite state.
 * Only the "provider without pause" and "provider that refuses" cases wrap the local provider.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import {
  createLocalSandboxProvider,
  supportsWorkspacePause,
  type SandboxProvider,
  type SandboxWorkspace,
  type ServiceRecord,
  type StartServiceInput
} from "../../harness-os-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxSqliteStateStore,
  isManagedSandboxRecord,
  isManagedSandboxState,
  type ManagedSandbox,
  type ManagedSandboxRecord
} from "./index.js";

const NODE = process.execPath;
const write = (file: string, text: string) => ({ command: NODE, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)})`] });
const read = (file: string) => ({ command: NODE, args: ["-e", `process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}, 'utf8'))`] });

/** Provider wrapper knobs: hide the capability, make it refuse, and record what reached it. */
interface PauseHost {
  readonly calls: string[];
  failPause: boolean;
  failResume: boolean;
  /** Runs inside pause / resumePaused before the provider acts. */
  probe?: (verb: "pause" | "resume", workspace: SandboxWorkspace) => void | Promise<void>;
}

function pauseHost(): PauseHost {
  return { calls: [], failPause: false, failResume: false };
}

/** The local provider without the pause capability (a provider that predates it). */
function withoutPause(base: SandboxProvider): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "supportsPause" || prop === "pause" || prop === "resumePaused") return undefined;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

/** The local provider, with its own pause capability observed and optionally refused. */
function observed(base: SandboxProvider, host: PauseHost): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "pause" && typeof value === "function") {
        return async (workspace: SandboxWorkspace) => {
          host.calls.push(`pause:${workspace.id}`);
          await host.probe?.("pause", workspace);
          if (host.failPause) throw new Error("runtime refused to stop");
          return (value as (w: SandboxWorkspace) => Promise<void>).call(target, workspace);
        };
      }
      if (prop === "resumePaused" && typeof value === "function") {
        return async (workspace: SandboxWorkspace) => {
          host.calls.push(`resume:${workspace.id}`);
          await host.probe?.("resume", workspace);
          if (host.failResume) throw new Error("runtime refused to start");
          return (value as (w: SandboxWorkspace) => Promise<SandboxWorkspace>).call(target, workspace);
        };
      }
      if (prop === "createWorkspace" && typeof value === "function") {
        return async (...args: unknown[]) => {
          const workspace = await (value as (...a: unknown[]) => Promise<SandboxWorkspace>).apply(target, args);
          host.calls.push(`create:${workspace.id}`);
          return workspace;
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

describe("managed sandbox: the paused state keeps the workspace", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let artifacts: ArtifactFS;
  let host: PauseHost;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-root-"));
    artifacts = createArtifactFs({ root: artifactRoot });
    host = pauseHost();
  });

  afterEach(async () => {
    for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
  });

  const runtime = (
    options: { tenantId?: string; pause?: boolean; nowIso?: () => string; provider?: SandboxProvider } = {}
  ): ManagedSandbox => {
    const local = options.provider ?? createLocalSandboxProvider({ baseDir });
    return createManagedSandbox({
      provider: options.pause === false ? withoutPause(local) : observed(local, host),
      artifacts,
      rootDir: managedRoot,
      tenantId: options.tenantId ?? "tenant-a",
      ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {})
    });
  };

  /** The record as it is ON DISK right now (the last registry line for the id), not in memory. */
  const durable = (tenantId: string, id: string): ManagedSandboxRecord | undefined => {
    const lines = readFileSync(path.join(managedRoot, "registry.jsonl"), "utf8").trim().split("\n");
    return lines.map((line) => JSON.parse(line) as ManagedSandboxRecord).filter((r) => r.id === id && r.tenantId === tenantId).at(-1);
  };

  it("exposes the provider capability: the local provider can pause, a stripped one cannot", () => {
    expect(isManagedSandboxState("paused")).toBe(true);
    expect(supportsWorkspacePause(createLocalSandboxProvider({ baseDir }))).toBe(true);
    expect(supportsWorkspacePause(withoutPause(createLocalSandboxProvider({ baseDir })))).toBe(false);
    expect(runtime().supportsPause).toBe(true);
    expect(runtime({ pause: false }).supportsPause).toBe(false);
  });

  it("paused -> resume keeps the bytes on disk in the SAME workspace (id, rootDir, generation)", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "s1" });
    const workspace = allocated.workspace!;
    await m.exec("s1", write("memory.txt", "counter=41"));

    const paused = await m.pause!("s1");
    expect(paused).toMatchObject({ state: "paused", generation: 1, workspace: { id: workspace.id, rootDir: workspace.rootDir } });
    expect(paused.pausedAt).toBeDefined();
    expect(paused.snapshotRef).toBeUndefined(); // nothing captured
    expect(paused.pendingCleanup).toBeUndefined(); // nothing released
    expect(paused.hibernateCount).toBe(0);
    expect(durable("tenant-a", "s1")?.state).toBe("paused");
    // The workspace is still on disk, byte for byte, while paused.
    expect(readFileSync(path.join(workspace.rootDir, "memory.txt"), "utf8")).toBe("counter=41");
    expect(await m.pause!("s1")).toEqual(paused); // idempotent, no second provider call
    expect(host.calls.filter((c) => c.startsWith("pause:"))).toEqual([`pause:${workspace.id}`]);

    for (const attempt of [
      () => m.exec("s1", read("memory.txt")),
      () => m.execWithSensitiveEnv("s1", read("memory.txt"), [{ name: "TOKEN", value: "x" }]),
      () => m.startService("s1", { id: "web", command: NODE, argv: ["-e", "setInterval(()=>{},1000)"], ports: [] }),
      () => m.serviceLogs("s1", "web")
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "paused" });
    }
    expect(m.report("s1").execCount).toBe(1);
    expect(m.touch("s1").state).toBe("paused");

    const resumed = await m.resume("s1");
    expect(resumed).toMatchObject({ state: "active", generation: 1, workspace: { id: workspace.id, rootDir: workspace.rootDir } });
    expect(resumed.pausedAt).toBeUndefined();
    expect(resumed.resumeCount).toBe(0); // a resume from hibernation is the only one counted there
    expect(host.calls.filter((c) => c.startsWith("create:"))).toHaveLength(1); // no fresh workspace
    expect((await m.exec("s1", read("memory.txt"))).stdout).toBe("counter=41");
  });

  it("writes `paused` durably before the provider stops, and starts the provider before writing `active`", async () => {
    const m = runtime();
    await m.allocate({ id: "order" });
    const seen: string[] = [];
    host.probe = (verb) => {
      seen.push(`${verb}:${durable("tenant-a", "order")?.state}`);
    };
    await m.pause!("order");
    await m.resume("order");
    expect(seen).toEqual(["pause:paused", "resume:paused"]);
  });

  it("ensureActive resumes a paused sandbox in place and reports the wake", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "wake" });
    await m.pause!("wake");
    const woken = await m.ensureActive("wake", { now: "2099-01-01T00:00:00.000Z" });
    expect(woken).toMatchObject({
      resumed: true,
      record: { state: "active", generation: 1, lastActivityAt: "2099-01-01T00:00:00.000Z", workspace: { id: allocated.workspace!.id } }
    });
    expect((await m.ensureActive("wake")).resumed).toBe(false);
  });

  it("paused -> destroy releases the workspace like a running one (never orphaned)", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "gone", spec: { files: { "notes.txt": "x" } } });
    await m.pause!("gone");
    expect(existsSync(allocated.workspace!.rootDir)).toBe(true);
    const destroyed = await m.destroy("gone");
    expect(destroyed).toMatchObject({ state: "destroyed" });
    expect(destroyed.pendingCleanup).toBeUndefined();
    expect(destroyed.workspace).toBeUndefined();
    expect(destroyed.pausedAt).toBeUndefined();
    expect(existsSync(allocated.workspace!.rootDir)).toBe(false);
    await expect(m.resume("gone")).rejects.toMatchObject({ code: "not_hibernated" });
  });

  it("an unsupported provider refuses pause with `pause_unsupported`, so the caller hibernates instead", async () => {
    const m = runtime({ pause: false });
    await m.allocate({ id: "plain", spec: { files: { "notes.txt": "kept" } } });
    await expect(m.pause!("plain")).rejects.toMatchObject({ code: "pause_unsupported" });
    expect(m.get("plain")?.state).toBe("active");
    expect(durable("tenant-a", "plain")?.state).toBe("active");
    // The fallback is today's hibernate, unchanged.
    expect((await m.hibernate("plain")).state).toBe("hibernated");
    const resumed = await m.resume("plain");
    expect(resumed).toMatchObject({ state: "active", generation: 2 });
    expect((await m.exec("plain", read("notes.txt"))).stdout).toBe("kept");
  });

  it("hibernate behaviour is unchanged by the pause capability: same records, same fresh workspace on resume", async () => {
    const clock = (): (() => string) => {
      let tick = Date.parse("2026-11-19T00:00:00.000Z");
      return () => new Date((tick += 1000)).toISOString();
    };
    const run = async (pause: boolean, root: string) => {
      const m = createManagedSandbox({
        provider: pause ? createLocalSandboxProvider({ baseDir }) : withoutPause(createLocalSandboxProvider({ baseDir })),
        // Each run has its own artifact store, so both snapshots are the first version of their bundle.
        artifacts: createArtifactFs({ root: path.join(root, "artifacts") }),
        rootDir: root,
        tenantId: "tenant-a",
        nowIso: clock()
      });
      const allocated = await m.allocate({ id: "h", spec: { files: { "a.txt": "A" } } });
      await m.exec("h", write("b.txt", "B"));
      const parked = await m.hibernate("h");
      const resumed = await m.resume("h");
      // Workspace handles are random per run (and the snapshot names its source workspace, so its hash
      // differs too); everything else must match byte for byte.
      const strip = (r: ManagedSandboxRecord) => {
        const { workspace, pendingCleanup, snapshotRef, ...rest } = r;
        const { sourceWorkspaceId, ...metadata } = (snapshotRef?.metadata ?? {}) as Record<string, unknown>;
        return {
          ...rest,
          hasWorkspace: workspace !== undefined,
          hasPendingCleanup: pendingCleanup !== undefined,
          snapshot: snapshotRef === undefined ? undefined : { kind: snapshotRef.kind, sizeBytes: snapshotRef.sizeBytes, metadata, sourced: typeof sourceWorkspaceId === "string" }
        };
      };
      expect(resumed.workspace!.id).not.toBe(allocated.workspace!.id); // hibernate still mints a FRESH workspace
      expect(existsSync(allocated.workspace!.rootDir)).toBe(false); // and released the old one
      expect((await m.exec("h", read("b.txt"))).stdout).toBe("B");
      const lines = readFileSync(path.join(root, "registry.jsonl"), "utf8").trim().split("\n").map((l) => strip(JSON.parse(l) as ManagedSandboxRecord));
      return { parked: strip(parked), resumed: strip(resumed), lines };
    };
    const rootA = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-hibA-"));
    const rootB = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-hibB-"));
    try {
      const withPause = await run(true, rootA);
      const without = await run(false, rootB);
      expect(withPause).toEqual(without);
      for (const line of withPause.lines) expect(Object.keys(line)).not.toContain("pausedAt");
    } finally {
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it("undoes a refused pause, and stays paused when it cannot prove the restart", async () => {
    const m = runtime();
    await m.allocate({ id: "flaky" });
    host.failPause = true;
    await expect(m.pause!("flaky")).rejects.toMatchObject({ code: "pause_failed" });
    expect(m.get("flaky")?.state).toBe("active");
    expect(host.calls.at(-1)).toMatch(/^resume:/); // the half-done pause was undone first
    expect((await m.exec("flaky", { command: NODE, args: ["-e", "process.exit(0)"] })).exitCode).toBe(0);

    host.failResume = true;
    await expect(m.pause!("flaky")).rejects.toMatchObject({ code: "pause_failed" });
    expect(m.get("flaky")?.state).toBe("paused"); // fail closed: work stays refused

    await expect(m.resume("flaky")).rejects.toMatchObject({ code: "pause_failed" });
    expect(m.get("flaky")?.state).toBe("paused");
    host.failResume = false;
    host.failPause = false;
    expect((await m.resume("flaky")).state).toBe("active");
  });

  it("refuses pause from the wrong state with typed codes", async () => {
    const m = runtime();
    await expect(m.pause!("ghost")).rejects.toMatchObject({ code: "not_found" });
    await m.allocate({ id: "w" });
    await m.hibernate("w");
    await expect(m.pause!("w")).rejects.toMatchObject({ code: "not_active" });
    await m.destroy("w");
    await expect(m.pause!("w")).rejects.toMatchObject({ code: "not_active" });
  });

  it("snapshots and hibernates a paused sandbox; hibernate then releases the workspace", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "park", spec: { files: { "notes.txt": "kept" } } });
    await m.pause!("park");
    const ref = await m.snapshot("park");
    expect(m.get("park")).toMatchObject({ state: "paused", snapshotRef: { id: ref.id } });

    const parked = await m.hibernate("park");
    expect(parked).toMatchObject({ state: "hibernated", hibernateCount: 1 });
    expect(parked.pausedAt).toBeUndefined();
    expect(parked.pendingCleanup).toBeUndefined();
    expect(existsSync(allocated.workspace!.rootDir)).toBe(false);
    const resumed = await m.resume("park");
    expect(resumed).toMatchObject({ state: "active", generation: 2 });
    expect((await m.exec("park", read("notes.txt"))).stdout).toBe("kept");
  });

  it("the idle reaper treats paused like hibernated: never a candidate, never reported", async () => {
    let epoch = Date.parse("2026-11-19T08:00:00.000Z");
    const now = (): string => new Date(epoch).toISOString();
    const m = runtime({ nowIso: now });
    for (const id of ["aa", "bb", "cc"]) await m.allocate({ id });
    await m.pause!("bb");
    await m.hibernate("cc");
    epoch += 10 * 60_000;
    const report = await m.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    expect(report).toEqual({ hibernated: ["aa"], skipped: [] });
    expect(m.get("bb")?.state).toBe("paused");
  });

  it("a pause that lands while the sweep is busy is declined as `paused`, not a failure", async () => {
    let epoch = Date.parse("2026-11-19T08:00:00.000Z");
    const now = (): string => new Date(epoch).toISOString();
    const m = runtime({ nowIso: now });
    await m.allocate({ id: "aa" });
    await m.allocate({ id: "bb" });
    epoch += 10 * 60_000;
    // The sweep selects "bb" while it is still active; the pause lands while the sweep is busy
    // hibernating "aa", so the sweep's own hibernate of "bb" finds it paused under the fence.
    const sweep = m.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    await m.pause!("bb");
    const report = await sweep;
    expect(report.hibernated).toEqual(["aa"]);
    expect(report.skipped).toEqual([{ id: "bb", reason: "paused" }]);
    expect(m.get("bb")?.state).toBe("paused");
  });

  it("fences a paused binding on restart and recovers it back to paused, then resumes it in place", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "survivor" });
    await m.exec("survivor", write("memory.txt", "counter=7"));
    await m.pause!("survivor");

    const rebooted = runtime();
    expect(rebooted.get("survivor")).toMatchObject({ state: "recovery_required", pendingCleanup: { id: allocated.workspace!.id } });
    expect(rebooted.get("survivor")?.pausedAt).toBeDefined();
    await expect(rebooted.resume("survivor")).rejects.toMatchObject({ code: "recovery_required" });

    const recovered = await rebooted.recover("survivor", { approvedBaseDir: baseDir });
    expect(recovered).toMatchObject({ state: "paused", generation: 1, workspace: { id: allocated.workspace!.id } });
    await expect(rebooted.exec("survivor", read("memory.txt"))).rejects.toMatchObject({ code: "paused" });
    const resumed = await rebooted.resume("survivor");
    expect(resumed).toMatchObject({ state: "active", generation: 1, workspace: { id: allocated.workspace!.id, rootDir: allocated.workspace!.rootDir } });
    expect((await rebooted.exec("survivor", read("memory.txt"))).stdout).toBe("counter=7");
  });

  it("refuses to recover a paused binding with a provider that cannot pause", async () => {
    const m = runtime();
    await m.allocate({ id: "was-paused" });
    await m.pause!("was-paused");
    const withoutCapability = runtime({ pause: false });
    await expect(withoutCapability.recover("was-paused", { approvedBaseDir: baseDir })).rejects.toMatchObject({
      code: "recovery_unsupported"
    });
    expect(withoutCapability.get("was-paused")?.state).toBe("recovery_required");
    // Destroy from the fence still releases the workspace.
    const destroyed = await withoutCapability.destroy("was-paused", { approvedBaseDir: baseDir });
    expect(destroyed.pendingCleanup).toBeUndefined();
    expect(await readdir(baseDir)).not.toContain(path.basename(m.get("was-paused")?.workspace?.rootDir ?? "none"));
  });

  it("recovers a paused binding through a two-phase provider without pausing the uncommitted epoch", async () => {
    const m = runtime();
    const allocated = await m.allocate({ id: "epoch" });
    await m.exec("epoch", write("memory.txt", "counter=9"));
    await m.pause!("epoch");

    // A two-phase provider (like the container provider): a prepared handle is not live until commit,
    // so a pause of it would be refused.
    const base = createLocalSandboxProvider({ baseDir });
    let committed = false;
    const twoPhase = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "supportsWorkspaceAdoptionEpoch") return true;
        if (prop === "prepareWorkspaceAdoption") {
          return async (workspace: SandboxWorkspace, options: { approvedBaseDir: string; ownershipScope: string }) => {
            const adopted = await base.adoptWorkspace!(workspace, options);
            return { ...adopted, recoveryToken: "f".repeat(64) };
          };
        }
        if (prop === "commitWorkspaceAdoption") return async () => { committed = true; };
        if (prop === "pause") {
          return async () => {
            if (!committed) throw new Error("not the exact live handle");
          };
        }
        if (prop === "resumePaused") return async (workspace: SandboxWorkspace) => workspace;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const rebooted = createManagedSandbox({ provider: twoPhase, artifacts, rootDir: managedRoot, tenantId: "tenant-a" });
    const recovered = await rebooted.recover("epoch", { approvedBaseDir: baseDir });
    expect(recovered).toMatchObject({ state: "paused", workspace: { id: allocated.workspace!.id, rootDir: allocated.workspace!.rootDir } });
    expect(committed).toBe(true);
    expect(readFileSync(path.join(allocated.workspace!.rootDir, "memory.txt"), "utf8")).toBe("counter=9");
  });

  it("keeps two tenants' pauses apart", async () => {
    const a = runtime({ tenantId: "tenant-a" });
    const b = runtime({ tenantId: "tenant-b" });
    await a.allocate({ id: "shared" });
    await b.allocate({ id: "shared" });
    await a.pause!("shared");
    expect(b.get("shared")?.state).toBe("active");
    expect((await b.exec("shared", { command: NODE, args: ["-e", "process.stdout.write('b')"] })).stdout).toBe("b");
    expect(durable("tenant-a", "shared")?.state).toBe("paused");
    expect(durable("tenant-b", "shared")?.state).toBe("active");
  });

  it("validates persisted paused records and round-trips them through SQLite", async () => {
    const m = runtime();
    await m.allocate({ id: "v" });
    const paused = await m.pause!("v");
    expect(isManagedSandboxRecord(paused)).toBe(true);
    const { pausedAt: _pausedAt, ...withoutPausedAt } = paused;
    expect(isManagedSandboxRecord(withoutPausedAt)).toBe(false);
    const { workspace: _workspace, ...withoutWorkspace } = paused;
    expect(isManagedSandboxRecord(withoutWorkspace)).toBe(false);
    expect(isManagedSandboxRecord({ ...paused, pendingCleanup: paused.workspace })).toBe(false);
    expect(isManagedSandboxRecord({ ...paused, state: "active" })).toBe(false); // only paused/fenced carry pausedAt
    expect(isManagedSandboxRecord({ ...withoutWorkspace, state: "recovery_required", pendingCleanup: paused.workspace })).toBe(true);
    expect(
      isManagedSandboxRecord({ ...withoutWorkspace, state: "recovery_required", pendingCleanup: paused.workspace, frozenAt: paused.pausedAt })
    ).toBe(false); // a binding is frozen or paused, never both

    const databasePath = path.join(managedRoot, "state.sqlite");
    const store = createManagedSandboxSqliteStateStore({ databasePath, tenantId: "tenant-a" });
    store.registry.upsert(paused);
    store.close?.();
    const again = createManagedSandboxSqliteStateStore({ databasePath, tenantId: "tenant-a" });
    expect(again.registry.get("v")).toEqual(paused);
    again.close?.();
  });
});

describe("managed sandbox: services across a pause", () => {
  let baseDir: string;
  let artifactRoot: string;
  let artifacts: ArtifactFS;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-svc-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-pause-svc-art-"));
    artifacts = createArtifactFs({ root: artifactRoot });
  });

  afterEach(async () => {
    for (const dir of [baseDir, artifactRoot]) await rm(dir, { recursive: true, force: true });
  });

  /**
   * A service host double over the local provider: `pause` stops services, `resumePaused` restarts
   * only those named in `keptRunning` (like a runtime that kept their containers), so Core must
   * restart the rest and must NOT start the kept ones a second time.
   */
  function serviceProvider(keptRunning: Set<string>) {
    const base = createLocalSandboxProvider({ baseDir });
    const services = new Map<string, ServiceRecord>();
    const starts: string[] = [];
    const record = (workspace: SandboxWorkspace, id: string, status: ServiceRecord["status"]): ServiceRecord => ({
      id,
      workspaceId: workspace.id,
      status,
      providerKind: base.kind,
      ports: status === "running" ? [{ containerPort: 3000, protocol: "tcp", hostPort: 3000, host: "127.0.0.1" }] : [],
      startedAt: "2026-11-19T00:00:00.000Z",
      ...(status === "running" ? {} : { stoppedAt: "2026-11-19T00:00:01.000Z" })
    });
    const provider = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "supportsServices") return true;
        if (prop === "startService") {
          return async (workspace: SandboxWorkspace, input: StartServiceInput) => {
            const existing = services.get(input.id);
            if (existing?.status === "running") throw new Error(`duplicate start of ${input.id}`);
            starts.push(input.id);
            const started = record(workspace, input.id, "running");
            services.set(input.id, started);
            return started;
          };
        }
        if (prop === "stopService") {
          return async (workspace: SandboxWorkspace, id: string) => {
            const stopped = record(workspace, id, "killed");
            services.set(id, stopped);
            return stopped;
          };
        }
        if (prop === "listServices") return async () => [...services.values()];
        if (prop === "destroyWorkspace") {
          return async (workspace: SandboxWorkspace) => {
            services.clear(); // services die with their workspace
            return base.destroyWorkspace(workspace);
          };
        }
        if (prop === "pause") {
          return async (workspace: SandboxWorkspace) => {
            for (const id of services.keys()) services.set(id, record(workspace, id, "killed"));
          };
        }
        if (prop === "resumePaused") {
          return async (workspace: SandboxWorkspace) => {
            for (const id of keptRunning) if (services.has(id)) services.set(id, record(workspace, id, "running"));
            return workspace;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    return { provider, starts, services };
  }

  it("suspends services on pause and, on resume, restarts only those the provider did not keep running", async () => {
    const { provider, starts } = serviceProvider(new Set(["kept"]));
    let ms = 1_000;
    const m = createManagedSandbox({ provider, artifacts, tenantId: "tenant-a", nowMs: () => (ms += 1_000) });
    await m.allocate({ id: "svc" });
    await m.startService("svc", { id: "kept", command: NODE, ports: [{ containerPort: 3000 }] });
    await m.startService("svc", { id: "restarted", command: NODE, ports: [{ containerPort: 3000 }] });
    expect(starts).toEqual(["kept", "restarted"]);

    await m.pause!("svc");
    const whilePaused = await m.listServices("svc");
    expect(whilePaused.map((v) => [v.record.id, v.intentStatus])).toEqual([
      ["kept", "suspended"],
      ["restarted", "suspended"]
    ]);
    const charged = m.report("svc");
    expect(charged.serviceCount).toBe(2); // each running period was charged when it was paused

    await m.resume("svc");
    expect(starts).toEqual(["kept", "restarted", "restarted"]); // the kept one was not started twice
    const after = await m.listServices("svc");
    expect(after.map((v) => [v.record.id, v.record.status, v.intentStatus])).toEqual([
      ["kept", "running", "running"],
      ["restarted", "running", "running"]
    ]);
  });

  it("restarts suspended services when the provider cannot list what it kept running after a pause", async () => {
    const { provider, starts } = serviceProvider(new Set());
    let failList = false;
    const flaky = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "listServices" && failList) return async () => { throw new Error("runtime ps failed"); };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const m = createManagedSandbox({ provider: flaky, artifacts, tenantId: "tenant-a" });
    await m.allocate({ id: "ls" });
    await m.startService("ls", { id: "web", command: NODE, ports: [{ containerPort: 3000 }] });
    await m.pause!("ls");
    failList = true;
    expect((await m.resume("ls")).state).toBe("active");
    failList = false;
    expect(starts).toEqual(["web", "web"]);
    expect((await m.listServices("ls")).map((v) => v.intentStatus)).toEqual(["running"]);
  });

  it("restarts every suspended service after hibernate exactly as before (no adoption of provider state)", async () => {
    const { provider, starts } = serviceProvider(new Set());
    const m = createManagedSandbox({ provider, artifacts, tenantId: "tenant-a" });
    await m.allocate({ id: "hib" });
    await m.startService("hib", { id: "web", command: NODE, ports: [{ containerPort: 3000 }] });
    await m.hibernate("hib");
    await m.resume("hib");
    expect(starts).toEqual(["web", "web"]);
  });
});
