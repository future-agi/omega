/**
 * Durable, idempotent neutral -> tenant claim of a pre-started pool workspace (warm-pool-2).
 * Real files, a real allocation ledger and real crash processes; the container CLI is the fixture's simulated one.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownField } from "../../own-fields.js";
import { supportsPooledWorkspaceClaim } from "../managed-sandbox/adopt.js";
import type { SandboxWorkspace } from "../sandbox/types.js";
import type { ContainerSandboxProvider } from "./provider.js";
import * as sandboxDocker from "./index.js";
import {
  fixture, provider, launch, stopChild, cleanFixture, refused, readHandle, hasSignal, signalFile, waitFor,
  type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";

const POOL = "pool:warm-neutral";
const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});

interface Claimer {
  claimPooledWorkspace(workspace: SandboxWorkspace, options: { ownershipScope: string; sandboxId: string; label?: string }): Promise<SandboxWorkspace>;
  listPooledWorkspaces(): Promise<readonly { readonly workspaceId: string; readonly allocationKey: string }[]>;
}
function pooled(f: AllocationFixture): ContainerSandboxProvider & Claimer {
  const create = (sandboxDocker as unknown as Record<string, (config: object, pool: object) => ContainerSandboxProvider>)["createPooledContainerSandboxProvider"]!;
  return create({ baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" } }, { pooledWorkspaceScope: POOL }) as ContainerSandboxProvider & Claimer;
}
async function neutral(p: ContainerSandboxProvider, f: AllocationFixture, key: string): Promise<SandboxWorkspace> {
  return p.createAllocatedWorkspace({ allocationKey: key, ownershipScope: POOL, approvedBaseDir: f.baseDir });
}
function inode(workspace: SandboxWorkspace): string { return lstatSync(workspace.rootDir).ino.toString(); }
async function usable(p: ContainerSandboxProvider, workspace: SandboxWorkspace): Promise<boolean> {
  try { return await p.withHostWorkspaceOperation(workspace, async () => true); } catch { return false; }
}
async function crashInClaim(f: AllocationFixture, cut: string, label: string): Promise<SandboxWorkspace> {
  const plan = { cut, poolScope: POOL, tenant: "tenant-a", sandboxId: "sbx-a" } as unknown as ChildPlan;
  const c = launch(f, plan, label, new URL("./pooled-workspace-claim.child.ts", import.meta.url));
  children.push(c);
  expect((await c.done).signal, "the claim actor died at the requested cut").toBe("SIGKILL");
  return readHandle(f);
}

describe.skipIf(process.platform === "win32")("pooled workspace claim: neutral -> tenant, durable and single-winner", () => {
  it("CLAIM-00: the container provider advertises the pooled claim capability", () => {
    const f = fresh();
    expect(supportsPooledWorkspaceClaim(pooled(f))).toBe(true);
    // A provider without a pool keeps answering "unsupported", exactly as before.
    expect(supportsPooledWorkspaceClaim(provider(f))).toBe(false);
  });

  it("CLAIM-07: only a refusal that changed nothing is marked a refusal; a lost race and an ambiguous handoff are not", async () => {
    const f = fresh();
    const p = pooled(f);
    const isRefusal = (sandboxDocker as unknown as Record<string, (error: unknown) => boolean>)["isPooledClaimRefusal"]!;
    const tenantOwn = await p.createAllocatedWorkspace({ allocationKey: "tenant-own", ownershipScope: "tenant-a", approvedBaseDir: f.baseDir });
    const notMember = await p.claimPooledWorkspace(tenantOwn, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }).catch((error: unknown) => error);
    expect(isRefusal(notMember)).toBe(true);
    const member = await neutral(p, f, "pool-1");
    await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    const taken = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }).catch((error: unknown) => error);
    expect(isRefusal(taken)).toBe(true); // claimed by someone else: this claimant changed nothing
    // The claim is recorded, then the handoff fails: ambiguous, never a refusal.
    const other = await neutral(p, f, "pool-2");
    const restarted = pooled(f);
    vi.spyOn(restarted, "commitWorkspaceAdoption").mockRejectedValueOnce(new Error("handoff interrupted"));
    const ambiguous = await restarted.claimPooledWorkspace(other, { ownershipScope: "tenant-c", sandboxId: "sbx-c" }).catch((error: unknown) => error);
    expect(ambiguous).toBeInstanceOf(Error);
    expect(isRefusal(ambiguous)).toBe(false);
    expect((await restarted.listPooledWorkspaces()).map((e) => e.workspaceId)).not.toContain(other.id);
  });

  it("CLAIM-01: two concurrent claims of one pool workspace never both win", async () => {
    const f = fresh();
    const a = pooled(f), b = pooled(f);
    const member = await neutral(a, f, "pool-1");
    const results = await Promise.allSettled([
      a.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }),
      b.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" })
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // The loser cannot win later either: the claim is decided, not merely serialized.
    const winner = results[0]!.status === "fulfilled" ? { scope: "tenant-a", id: "sbx-a" } : { scope: "tenant-b", id: "sbx-b" };
    const loser = winner.scope === "tenant-a" ? { scope: "tenant-b", id: "sbx-b" } : { scope: "tenant-a", id: "sbx-a" };
    expect(await refused(() => a.claimPooledWorkspace(member, { ownershipScope: loser.scope, sandboxId: loser.id }))).toBe(true);
    expect(await refused(() => b.claimPooledWorkspace(member, { ownershipScope: loser.scope, sandboxId: loser.id }))).toBe(true);
  });

  it("CLAIM-01b: two concurrent claims over a pool of two get different workspaces", async () => {
    const f = fresh();
    const p = pooled(f);
    const one = await neutral(p, f, "pool-1"), two = await neutral(p, f, "pool-2");
    const [x, y] = await Promise.all([
      p.claimPooledWorkspace(one, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }),
      p.claimPooledWorkspace(two, { ownershipScope: "tenant-b", sandboxId: "sbx-b" })
    ]);
    expect(x.id).not.toBe(y.id);
  });

  it("CLAIM-02: a retried claim with the same allocation id returns the same workspace; another id is refused", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    const before = inode(member);
    const first = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    const again = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(again).toBe(first);
    expect(first.id).toBe(member.id);
    expect(first.rootDir).toBe(member.rootDir); // the bind mount of a pre-started container never moves
    expect(inode(first)).toBe(before);
    expect(await usable(p, first)).toBe(true);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-other" }))).toBe(true);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-a" }))).toBe(true);
    // A fresh provider instance (another process after restart) recovers the same answer.
    const restarted = pooled(f);
    const recovered = await restarted.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(recovered.id).toBe(member.id);
    expect(recovered.rootDir).toBe(member.rootDir);
  });

  it("CLAIM-03: a crash between the claim record and the identity handoff recovers to exactly one owner", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-directory-sync", "claim-recorded");
    const before = inode(member);
    const p = pooled(f);
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).not.toContain(member.id);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }))).toBe(true);
    const owned = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(owned.id).toBe(member.id);
    expect(owned.rootDir).toBe(member.rootDir);
    expect(inode(owned)).toBe(before);
    expect(await usable(p, owned)).toBe(true);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }))).toBe(true);
  });

  it("CLAIM-04: a crash before the claim record is published recovers back to neutral", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-fsync", "claim-unpublished");
    const p = pooled(f);
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).toContain(member.id);
    const owned = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" });
    expect(owned.id).toBe(member.id);
    expect(await usable(p, owned)).toBe(true);
  });

  it("CLAIM-05: a claimed workspace is never listed as neutral again; tenant workspaces are never listed", async () => {
    const f = fresh();
    const p = pooled(f);
    const one = await neutral(p, f, "pool-1"), two = await neutral(p, f, "pool-2");
    await p.createAllocatedWorkspace({ allocationKey: "tenant-own", ownershipScope: "tenant-a", approvedBaseDir: f.baseDir });
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId).sort()).toEqual([one.id, two.id].sort());
    await p.claimPooledWorkspace(one, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).toEqual([two.id]);
    expect((await pooled(f).listPooledWorkspaces()).map((e) => e.workspaceId)).toEqual([two.id]);
  });

  it("CLAIM-06: refusals destroy nothing (non-member, no pool configured, tenant naming the pool scope)", async () => {
    const f = fresh();
    const p = pooled(f);
    const tenantOwn = await p.createAllocatedWorkspace({ allocationKey: "tenant-own", ownershipScope: "tenant-a", approvedBaseDir: f.baseDir });
    expect(await refused(() => p.claimPooledWorkspace(tenantOwn, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }))).toBe(true);
    expect(await usable(p, tenantOwn)).toBe(true);
    const member = await neutral(p, f, "pool-1");
    const unconfigured = provider(f) as ContainerSandboxProvider & Claimer;
    expect(await refused(() => unconfigured.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }))).toBe(true);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: POOL, sandboxId: "sbx-a" }))).toBe(true);
    expect(await usable(p, member)).toBe(true);
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).toEqual([member.id]);
    expect(ownField(member, "id")).toBe(member.id);
  });
  it("CLAIM-08: a claim cannot pass a pool destroy already waiting in admission; the destroy still runs and nothing is claimed", async () => {
    const f = fresh();
    const p = pooled(f);
    const isRefusal = (sandboxDocker as unknown as Record<string, (error: unknown) => boolean>)["isPooledClaimRefusal"]!;
    const member = await neutral(p, f, "pool-1");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const busy = p.withHostWorkspaceOperation(member, async () => { entered(); await held; });
    await inside;
    const destroying = p.destroyWorkspace(member); // phase "destroying": waits for the busy operation
    const claim = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }).catch((error: unknown) => error);
    expect(claim).toBeInstanceOf(Error); // a closing workspace is not claimable
    expect(isRefusal(claim)).toBe(true); // and nothing was changed
    release();
    await busy; await destroying;
    expect(existsSync(member.rootDir)).toBe(false);
    expect(await p.listPooledWorkspaces()).toEqual([]);
  });

  it("CLAIM-09: after a claim the pool's own handle can no longer destroy the workspace; the claimant's handle can", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    const claimed = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(await refused(() => p.destroyWorkspace(member))).toBe(true);
    expect(existsSync(claimed.rootDir)).toBe(true);
    expect(await usable(p, claimed)).toBe(true);
    await p.destroyWorkspace(claimed);
    expect(existsSync(claimed.rootDir)).toBe(false);
  });

  it("CLAIM-10: a pool destroy admitted before the claim finishes cannot delete the claimed workspace", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    // The claim holds the workspace's admission while it records, so a destroy begun meanwhile waits for it.
    const [claim, destroy] = await Promise.allSettled([
      p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }),
      p.destroyWorkspace(member)
    ]);
    if (claim.status === "fulfilled") {
      expect(destroy.status).toBe("rejected");
      expect(existsSync(member.rootDir)).toBe(true);
      expect(await usable(p, claim.value)).toBe(true);
    } else {
      expect(destroy.status).toBe("fulfilled"); // the destroy won; nothing is bound to a deleted workspace
      expect(existsSync(member.rootDir)).toBe(false);
    }
  });

  it("CLAIM-11: pool-scope cleanup of a claimed allocation refuses and deletes nothing", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    const claimed = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    const request = { allocationKey: "pool-1", ownershipScope: POOL, approvedBaseDir: f.baseDir };
    expect(await refused(() => p.cleanupWorkspaceAllocation(request))).toBe(true);
    expect(await refused(() => pooled(f).cleanupWorkspaceAllocation(request))).toBe(true);
    expect(existsSync(claimed.rootDir)).toBe(true);
    expect(await usable(p, claimed)).toBe(true);
  });

  it("CLAIM-12: two real processes race one pooled workspace; exactly one wins, the loser is a refusal, one pool-claimed event", async () => {
    const f = fresh();
    // The allocating process is gone (killed before it published anything): the workspace is neutral and claimable
    // from any live process, which is the only state in which two processes can race for it.
    await crashInClaim(f, "after-event-fsync", "race-allocator");
    const racers = [{ label: "racer-a", tenant: "tenant-a", sandboxId: "sbx-a" }, { label: "racer-b", tenant: "tenant-b", sandboxId: "sbx-b" }];
    const running: RunningChild[] = [];
    for (const r of racers) {
      running.push(launch(f, { poolScope: POOL, tenant: r.tenant, sandboxId: r.sandboxId } as unknown as ChildPlan, r.label, new URL("./pooled-workspace-claim-race.child.ts", import.meta.url)));
    }
    children.push(...running);
    await waitFor(() => racers.every((r) => hasSignal(f, `ready-${r.label}`)), "A racer never reached the barrier.");
    signalFile(f, "go");
    for (const c of running) expect((await c.done).code).toBe(0);
    const results = racers.map((r) => JSON.parse(readFileSync(path.join(f.scratch, `result-${r.label}.json`), "utf8")) as { won: boolean; refusal: boolean });
    expect(results.filter((r) => r.won)).toHaveLength(1);
    expect(results.find((r) => !r.won)!.refusal).toBe(true);
    const digest = createHash("sha256").update(POOL).update("\0").update("pool-neutral-crash").digest("hex");
    const shard = path.join(f.baseDir, ".omega-container-workspace-ownership", "allocations", digest.slice(0, 2));
    const claimed = readdirSync(shard).filter((name) => name.startsWith(`${digest}.`) && readFileSync(path.join(shard, name), "utf8").includes('"pool-claimed"'));
    expect(claimed).toHaveLength(1);
  });

  it("CLAIM-13: a claimed workspace whose handoff never finished is listed for a reaper, and a pool-handle listing never shows it as neutral", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-directory-sync", "claim-recorded-listed");
    const p = pooled(f) as ContainerSandboxProvider & { listClaimedPooledWorkspaces(): Promise<readonly { workspaceId: string; claim: { ownershipScope: string; claimKey: string } }[]> };
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).not.toContain(member.id);
    const claimed = await p.listClaimedPooledWorkspaces();
    expect(claimed.map((e) => ({ id: e.workspaceId, scope: e.claim.ownershipScope, key: e.claim.claimKey }))).toEqual([{ id: member.id, scope: "tenant-a", key: "sbx-a" }]);
    // The recorded claimant finishes the handoff; afterwards the claimed row is still listed until it is destroyed.
    const owned = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    await p.destroyWorkspace(owned);
    expect(await p.listClaimedPooledWorkspaces()).toEqual([]);
  });
});
