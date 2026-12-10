/**
 * Adoption of a pooled workspace (claim an unclaimed member of a pool, atomically). A REAL local
 * provider creates the pooled workspaces under a neutral scope; the claim capability is a small test
 * pool over it ({@link testPool}) that refuses anything but an unclaimed member, atomically. Real
 * artifact store and JSONL / SQLite state.
 */
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "../../harness-os-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxSqliteStateStore,
  supportsPooledWorkspaceClaim,
  type ManagedSandbox,
  type ManagedSandboxStateStore,
  type SandboxPooledClaimOptions
} from "./index.js";

const NODE = process.execPath;

interface TestPool {
  readonly provider: SandboxProvider;
  readonly claims: Array<{ workspaceId: string; options: SandboxPooledClaimOptions }>;
  readonly destroyed: string[];
  fill(count: number): Promise<SandboxWorkspace[]>;
  /** Return a malformed handle from the next claim. */
  malformNext: boolean;
  /** Return this handle from the next claim instead of the member (a pool that breaks its contract). */
  returnNext: SandboxWorkspace | undefined;
}

/** A warm pool over the local provider: neutral members, each claimable once, refusals destroy nothing. */
function testPool(base: SandboxProvider): TestPool {
  const members = new Map<string, SandboxWorkspace>();
  const claimed = new Set<string>();
  const pool: TestPool = {
    claims: [],
    destroyed: [],
    malformNext: false,
    returnNext: undefined,
    async fill(count) {
      const made: SandboxWorkspace[] = [];
      for (let i = 0; i < count; i += 1) {
        const workspace = await base.createWorkspace({ prefix: "omega-wsbx-pool-", ownershipScope: "pool" });
        members.set(workspace.id, workspace);
        made.push(workspace);
      }
      return made;
    },
    provider: undefined as unknown as SandboxProvider
  };
  (pool as { provider: SandboxProvider }).provider = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "supportsPooledWorkspaceClaim") return true;
      if (prop === "claimPooledWorkspace") {
        return async (workspace: SandboxWorkspace, options: SandboxPooledClaimOptions) => {
          pool.claims.push({ workspaceId: workspace.id, options });
          const member = members.get(workspace.id);
          if (member === undefined || claimed.has(workspace.id)) throw new Error("not an unclaimed member of this pool");
          claimed.add(workspace.id); // atomic: before any await
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (pool.malformNext) {
            pool.malformNext = false;
            return { ...member, label: 42 as unknown as string };
          }
          if (pool.returnNext !== undefined) {
            const handle = pool.returnNext;
            pool.returnNext = undefined;
            return handle;
          }
          return { ...member, ...(options.label !== undefined ? { label: options.label } : {}) };
        };
      }
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          pool.destroyed.push(workspace.id);
          return target.destroyWorkspace(workspace);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
  return pool;
}

describe("managed sandbox: adopting a pooled workspace", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let artifacts: ArtifactFS;
  let pool: TestPool;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-adopt-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-adopt-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-adopt-root-"));
    artifacts = createArtifactFs({ root: artifactRoot });
    pool = testPool(createLocalSandboxProvider({ baseDir }));
  });

  afterEach(async () => {
    for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
  });

  const runtime = (tenantId: string, stateStore?: ManagedSandboxStateStore): ManagedSandbox =>
    createManagedSandbox({
      provider: pool.provider,
      artifacts,
      tenantId,
      ...(stateStore !== undefined ? { stateStore } : { rootDir: managedRoot })
    });

  it("binds a pooled workspace as a new active sandbox that then lives a normal life", async () => {
    const [member] = await pool.fill(1);
    const m = runtime("tenant-a");
    const record = await m.adopt({ id: "warm-1", label: "from the pool", workspace: member! });
    expect(record).toMatchObject({
      state: "active",
      tenantId: "tenant-a",
      generation: 1,
      label: "from the pool",
      hibernateCount: 0,
      workspace: { id: member!.id, rootDir: member!.rootDir }
    });
    expect(record.lastActivityAt).toBe(record.createdAt);
    expect(pool.claims).toEqual([
      { workspaceId: member!.id, options: { ownershipScope: "tenant-a", sandboxId: "warm-1", label: "from the pool" } }
    ]);

    await m.exec("warm-1", { command: NODE, args: ["-e", "require('fs').writeFileSync('mine.txt','a')"] });
    expect(m.report("warm-1").execCount).toBe(1);
    await m.hibernate("warm-1");
    const resumed = await m.resume("warm-1");
    expect(resumed.generation).toBe(2);
    expect(existsSync(path.join(resumed.workspace!.rootDir, "mine.txt"))).toBe(true);
    expect((await m.destroy("warm-1")).state).toBe("destroyed");
  });

  it("20 concurrent claims from two tenants never share a workspace or a file", async () => {
    const members = await pool.fill(20);
    const a = runtime("tenant-a");
    const b = runtime("tenant-b");
    const adopted = await Promise.all(
      members.map((member, i) => (i % 2 === 0 ? a : b).adopt({ id: `claim-${i}`, workspace: member }))
    );
    const ids = adopted.map((record) => record.workspace!.id);
    expect(new Set(ids).size).toBe(20);
    expect(a.list().map((r) => r.workspace!.id).filter((id) => b.list().some((r) => r.workspace!.id === id))).toEqual([]);

    // Each tenant writes into its own sandboxes; no tenant-B workspace ever holds tenant A's file.
    await Promise.all(a.list().map((r) => a.exec(r.id, { command: NODE, args: ["-e", "require('fs').writeFileSync('secret-a.txt','A')"] })));
    for (const record of b.list()) {
      expect(readdirSync(record.workspace!.rootDir)).not.toContain("secret-a.txt");
    }

    // A handle tenant A already claimed is refused to tenant B, and nothing is destroyed.
    await expect(b.adopt({ id: "steal", workspace: members[0]! })).rejects.toMatchObject({ code: "adoption_failed" });
    expect(pool.destroyed).toEqual([]);
    expect((await a.exec("claim-0", { command: NODE, args: ["-e", "process.stdout.write('still mine')"] })).stdout).toBe("still mine");
    expect(b.get("steal")).toBeUndefined();
  });

  it("lets only one of two concurrent adopts of the same handle win", async () => {
    const [member] = await pool.fill(1);
    const m = runtime("tenant-a");
    const results = await Promise.allSettled([m.adopt({ id: "one", workspace: member! }), m.adopt({ id: "two", workspace: member! })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(["adoption_failed"]);
    expect(m.list()).toHaveLength(1);
  });

  it("refuses a handle already bound in the tenant before asking the provider, and destroys nothing", async () => {
    const m = runtime("tenant-a");
    const live = await m.allocate({ id: "live", spec: { files: { "keep.txt": "keep" } } });
    await expect(m.adopt({ id: "hijack", workspace: live.workspace! })).rejects.toMatchObject({ code: "adoption_failed" });
    expect(pool.claims).toEqual([]);
    expect(pool.destroyed).toEqual([]);
    expect((await m.exec("live", { command: NODE, args: ["-e", "process.stdout.write(require('fs').readFileSync('keep.txt','utf8'))"] })).stdout).toBe("keep");

    // A workspace that is not a pool member at all: the provider refuses, nothing is destroyed.
    const stranger = await createLocalSandboxProvider({ baseDir }).createWorkspace({ ownershipScope: "tenant-b" });
    await expect(m.adopt({ id: "stranger", workspace: stranger })).rejects.toMatchObject({ code: "adoption_failed" });
    expect(pool.destroyed).toEqual([]);
    expect(existsSync(stranger.rootDir)).toBe(true);
  });

  it("refuses a claimed handle another sandbox already holds (a pool that broke its contract), and destroys nothing", async () => {
    const m = runtime("tenant-a");
    const live = await m.allocate({ id: "live", spec: { files: { "keep.txt": "keep" } } });
    const liveWorkspace = live.workspace!;
    const [first, second] = await pool.fill(2);

    // The claim hands back the live sandbox's own handle.
    pool.returnNext = liveWorkspace;
    await expect(m.adopt({ id: "dup", workspace: first! })).rejects.toMatchObject({ code: "adoption_failed" });
    // The same workspace under another id: matched by its directory.
    pool.returnNext = { ...liveWorkspace, id: "renamed-by-pool" };
    await expect(m.adopt({ id: "dup-dir", workspace: second! })).rejects.toMatchObject({ code: "adoption_failed" });

    expect(pool.claims.map((claim) => claim.workspaceId)).toEqual([first!.id, second!.id]);
    expect(pool.destroyed).toEqual([]);
    expect(m.get("dup")).toBeUndefined();
    expect(m.get("dup-dir")).toBeUndefined();
    expect(m.get("live")).toMatchObject({ state: "active", workspace: { id: liveWorkspace.id } });
    expect(existsSync(liveWorkspace.rootDir)).toBe(true);
    expect((await m.exec("live", { command: NODE, args: ["-e", "process.stdout.write(require('fs').readFileSync('keep.txt','utf8'))"] })).stdout).toBe("keep");
    // After a restart exactly one record holds the workspace (a restart parks a live binding for recovery).
    const holders = runtime("tenant-a")
      .list()
      .filter((record) => [record.workspace, record.pendingCleanup].some((bound) => bound?.rootDir === liveWorkspace.rootDir));
    expect(holders.map((record) => record.id)).toEqual(["live"]);
  });

  it("refuses bad input and providers without a pool with typed codes", async () => {
    const [member] = await pool.fill(1);
    const m = runtime("tenant-a");
    await m.adopt({ id: "taken", workspace: member! });
    const [other] = await pool.fill(1);
    await expect(m.adopt({ id: "taken", workspace: other! })).rejects.toMatchObject({ code: "duplicate_id" });
    await expect(m.adopt({ id: " bad", workspace: other! })).rejects.toMatchObject({ code: "invalid_id" });
    await expect(m.adopt({ id: "x", workspace: { id: "w" } as never })).rejects.toMatchObject({ code: "invalid_options" });
    await expect(m.adopt({ id: "x", label: 7 as never, workspace: other! })).rejects.toMatchObject({ code: "invalid_options" });

    const plain = createManagedSandbox({ provider: createLocalSandboxProvider({ baseDir }), artifacts, rootDir: managedRoot, tenantId: "tenant-c" });
    await expect(plain.adopt({ id: "x", workspace: other! })).rejects.toMatchObject({ code: "adoption_unsupported" });
    expect(supportsPooledWorkspaceClaim(createLocalSandboxProvider({ baseDir }))).toBe(false);
    expect(supportsPooledWorkspaceClaim(pool.provider)).toBe(true);
  });

  it("destroys a claimed workspace it cannot commit: a malformed handle or a failed record write", async () => {
    const [first, second] = await pool.fill(2);
    const m = runtime("tenant-a");
    pool.malformNext = true;
    await expect(m.adopt({ id: "malformed", workspace: first! })).rejects.toMatchObject({ code: "provider_invalid" });
    expect(pool.destroyed).toEqual([first!.id]);
    expect(m.get("malformed")).toBeUndefined();

    const sqlite = createManagedSandboxSqliteStateStore({ databasePath: path.join(managedRoot, "state.sqlite"), tenantId: "tenant-b" });
    let failWrites = true;
    const failing: ManagedSandboxStateStore = {
      tenantId: "tenant-b",
      meter: sqlite.meter,
      ...(sqlite.serviceIntents !== undefined ? { serviceIntents: sqlite.serviceIntents } : {}),
      registry: new Proxy(sqlite.registry, {
        get(target, prop, receiver) {
          if (prop === "upsert" && failWrites) {
            return () => {
              throw new Error("disk full");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
      }),
      close: () => sqlite.close?.()
    };
    const b = runtime("tenant-b", failing);
    await expect(b.adopt({ id: "unwritten", workspace: second! })).rejects.toThrow(/disk full/);
    expect(pool.destroyed).toEqual([first!.id, second!.id]);
    failWrites = false;
    expect(b.get("unwritten")).toBeUndefined();
    b.close?.();
  });
});
