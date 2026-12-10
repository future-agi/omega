/**
 * Durable tenant binding of a claimed pool workspace (warm-pool-2, P2-2).
 * Restart recovery runs under the claimant's ownership scope while the marker was written under the pool's scope: the
 * claim must therefore bind the tenant durably in the workspace marker, and recovery decides from that binding.
 * Real files, a real allocation ledger and real crash processes; the container CLI is the fixture's simulated one.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxWorkspace } from "../sandbox/types.js";
import type { ContainerSandboxProvider } from "./provider.js";
import * as sandboxDocker from "./index.js";
import {
  fixture, provider, launch, stopChild, cleanFixture, refused as refusedAny, readHandle,
  type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";

const POOL = "pool:warm-neutral";
/** A refusal must carry one of the ownership refusal codes; a wrong-reason failure (an unrelated throw) does not pass. */
const REFUSAL_CODES = ["unsafe_destroy", "invalid_workspace"] as const;
const refused = (operation: () => Promise<unknown>): Promise<boolean> => refusedAny(operation, REFUSAL_CODES);
const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});

type Pooled = ContainerSandboxProvider & {
  claimPooledWorkspace(workspace: SandboxWorkspace, options: { ownershipScope: string; sandboxId: string }): Promise<SandboxWorkspace>;
  listClaimedPooledWorkspaces(): Promise<readonly { workspaceId: string; claim: { ownershipScope: string; claimKey: string } }[]>;
};
function pooled(f: AllocationFixture, scope = POOL): Pooled {
  const create = (sandboxDocker as unknown as Record<string, (config: object, pool: object) => ContainerSandboxProvider>)["createPooledContainerSandboxProvider"]!;
  return create({ baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" } }, { pooledWorkspaceScope: scope }) as Pooled;
}
async function neutral(p: ContainerSandboxProvider, f: AllocationFixture, key: string): Promise<SandboxWorkspace> {
  return p.createAllocatedWorkspace({ allocationKey: key, ownershipScope: POOL, approvedBaseDir: f.baseDir });
}
function inode(workspace: SandboxWorkspace): string { return lstatSync(workspace.rootDir).ino.toString(); }
async function usable(p: ContainerSandboxProvider, workspace: SandboxWorkspace): Promise<boolean> {
  try { return await p.withHostWorkspaceOperation(workspace, async () => true); } catch { return false; }
}
function markerPath(f: AllocationFixture, workspace: SandboxWorkspace): string {
  return path.join(f.baseDir, ".omega-container-workspace-ownership", `${createHash("sha256").update(workspace.id).digest("hex")}.json`);
}
function readMarker(f: AllocationFixture, workspace: SandboxWorkspace): Record<string, unknown> {
  return JSON.parse(readFileSync(markerPath(f, workspace), "utf8")) as Record<string, unknown>;
}
function adoption(f: AllocationFixture, scope: string): { ownershipScope: string; approvedBaseDir: string } {
  return { ownershipScope: scope, approvedBaseDir: f.baseDir };
}
/** What a managed sandbox does on restart: adopt the persisted handle under the tenant's ownership scope. */
async function recover(p: ContainerSandboxProvider, f: AllocationFixture, handle: SandboxWorkspace, scope: string): Promise<SandboxWorkspace> {
  const prepared = await p.prepareWorkspaceAdoption(handle, adoption(f, scope));
  await p.commitWorkspaceAdoption(prepared, adoption(f, scope));
  return prepared;
}
async function crashInClaim(f: AllocationFixture, cut: string, label: string): Promise<SandboxWorkspace> {
  const plan = { cut, poolScope: POOL, tenant: "tenant-a", sandboxId: "sbx-a" } as unknown as ChildPlan;
  const c = launch(f, plan, label, new URL("./pooled-workspace-claim.child.ts", import.meta.url));
  children.push(c);
  expect((await c.done).signal, "the claim actor died at the requested cut").toBe("SIGKILL");
  return readHandle(f);
}
/** The claim is recorded, then the identity handoff fails: the ambiguous state a restart has to recover. */
async function claimedThenHandoffFailed(f: AllocationFixture, key: string): Promise<SandboxWorkspace> {
  return (await claimedThenHandoffFailedOn(f, key)).member;
}
/** Same as above, but also returns the provider instance that stayed alive (its registry holds the pool's unrotated handle). */
async function claimedThenHandoffFailedOn(f: AllocationFixture, key: string): Promise<{ member: SandboxWorkspace; restarted: Pooled }> {
  const p = pooled(f);
  const member = await neutral(p, f, key);
  const restarted = pooled(f);
  vi.spyOn(restarted, "commitWorkspaceAdoption").mockRejectedValueOnce(new Error("handoff interrupted"));
  await expect(restarted.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" })).rejects.toThrow("handoff interrupted");
  return { member, restarted };
}

describe.skipIf(process.platform === "win32")("pooled workspace claim: durable tenant binding and restart recovery under the tenant scope", () => {
  it("BIND-01: after the claim is recorded and the handoff fails, a restart recovers under the tenant scope to exactly one owner", async () => {
    const f = fresh();
    const member = await claimedThenHandoffFailed(f, "pool-1");
    const marker = readMarker(f, member);
    expect(marker["claimant"], "the claim bound its tenant and claim key in the marker").toEqual({ ownershipScope: "tenant-a", claimKey: "sbx-a" });
    const restarted = pooled(f);
    const owned = await recover(restarted, f, member, "tenant-a");
    expect(owned.id).toBe(member.id);
    expect(owned.rootDir).toBe(member.rootDir);
    expect(await usable(restarted, owned)).toBe(true);
    // The pool no longer has any authority over it: not by the public adoption verbs, not by a second claim.
    expect(await refused(() => recover(pooled(f), f, member, POOL))).toBe(true);
    expect(await refused(() => pooled(f).claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }))).toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b"))).toBe(true);
  });

  it("BIND-02: a real crash after the claim and its binding are durable also recovers under the tenant scope to exactly one owner", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-claim-binding", "bound-then-killed");
    const before = inode(member);
    const restarted = pooled(f);
    const owned = await recover(restarted, f, member, "tenant-a");
    expect(owned.id).toBe(member.id);
    expect(inode(owned)).toBe(before);
    expect(await usable(restarted, owned)).toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, POOL))).toBe(true);
    // The claimant's own retry is still idempotent after the tenant-scope recovery.
    const again = await pooled(f).claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(again.id).toBe(member.id);
  });

  it("BIND-03: a crash between the claim record and the binding leaves one claimant: nobody else can take or adopt it, and the claimant's retry completes", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-directory-sync", "claimed-unbound");
    const p = pooled(f);
    // Not neutral any more, and the pool scope may not adopt a workspace with a recorded claim.
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).not.toContain(member.id);
    expect(await refused(() => recover(pooled(f), f, member, POOL))).toBe(true);
    // A scope that is not the recorded claimant is refused, never a second owner (the recorded claimant: BIND-11).
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b"))).toBe(true);
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }))).toBe(true);
    expect((await p.listClaimedPooledWorkspaces()).map((e) => e.claim)).toEqual([{ ownershipScope: "tenant-a", claimKey: "sbx-a" }]);
    // The recorded claimant's retry binds and hands over; then the tenant scope recovers.
    const owned = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(readMarker(f, member)["claimant"]).toEqual({ ownershipScope: "tenant-a", claimKey: "sbx-a" });
    expect(await usable(p, owned)).toBe(true);
    const restarted = await recover(pooled(f), f, member, "tenant-a");
    expect(restarted.id).toBe(member.id);
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b"))).toBe(true);
  });

  it("BIND-04: a corrupt or missing binding is refused for every scope, never two owners, and destroys nothing", async () => {
    const f = fresh();
    const member = await claimedThenHandoffFailed(f, "pool-1");
    const file = markerPath(f, member);
    const original = readFileSync(file, "utf8");
    const bound = JSON.parse(original) as Record<string, unknown>;
    for (const corrupt of [
      { ...bound, claimant: "tenant-a" },
      { ...bound, claimant: {} },
      { ...bound, claimant: { ownershipScope: 7, claimKey: "sbx-a" } },
      { ...bound, claimant: { ownershipScope: "tenant-a" } },
      { ...bound, claimant: { ownershipScope: "tenant-a", claimKey: "sbx-a", extra: true } }
    ]) {
      writeFileSync(file, `${JSON.stringify(corrupt)}\n`);
      for (const scope of [POOL, "tenant-a", "tenant-b"]) {
        expect(await refused(() => recover(pooled(f), f, member, scope)), `corrupt ${JSON.stringify(corrupt["claimant"])} / ${scope}`).toBe(true);
      }
      expect(existsSync(member.rootDir)).toBe(true);
    }
    // A missing binding behaves as unbound: neither the pool nor another tenant adopts it; only the recorded claimant can (BIND-11).
    const { claimant: _gone, ...unbound } = bound;
    writeFileSync(file, `${JSON.stringify(unbound)}\n`);
    for (const scope of [POOL, "tenant-b"]) expect(await refused(() => recover(pooled(f), f, member, scope)), `missing / ${scope}`).toBe(true);
    expect(existsSync(member.rootDir)).toBe(true);
    const retried = await pooled(f).claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(retried.id).toBe(member.id);
    expect(readMarker(f, member)["claimant"]).toEqual({ ownershipScope: "tenant-a", claimKey: "sbx-a" });
  });

  it("BIND-05: the binding never names a different tenant than the claim, even when claimants race across provider instances", async () => {
    const f = fresh();
    const a = pooled(f), b = pooled(f), c = pooled(f);
    const member = await neutral(a, f, "pool-1");
    const results = await Promise.allSettled([
      a.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" }),
      b.claimPooledWorkspace(member, { ownershipScope: "tenant-b", sandboxId: "sbx-b" }),
      c.claimPooledWorkspace(member, { ownershipScope: "tenant-c", sandboxId: "sbx-c" })
    ]);
    const winners = ["tenant-a", "tenant-b", "tenant-c"].filter((_, index) => results[index]!.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const claimed = await pooled(f).listClaimedPooledWorkspaces();
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.claim.ownershipScope).toBe(winners[0]);
    expect((readMarker(f, member)["claimant"] as { ownershipScope: string }).ownershipScope).toBe(winners[0]);
    expect(await refused(() => recover(pooled(f), f, member, winners[0] === "tenant-a" ? "tenant-b" : "tenant-a"))).toBe(true);
    await recover(pooled(f), f, member, winners[0]!);
  });

  it("BIND-06: the pool scope's public adoption of an already claimed allocation is refused, before and after the handoff", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    const claimed = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(await refused(() => pooled(f).prepareWorkspaceAdoption(member, adoption(f, POOL)))).toBe(true);
    expect(await refused(() => p.prepareWorkspaceAdoption(claimed, adoption(f, POOL)))).toBe(true);
    expect(await usable(p, claimed)).toBe(true);
  });

  it("BIND-07: a pool scope is a reserved prefix, structurally disjoint from tenant scopes", () => {
    const f = fresh();
    for (const scope of ["tenant-a", "warm-pool", "POOL:x", " pool:x", "pool:", "pool"]) {
      expect(() => pooled(f, scope), scope).toThrow(/pooledWorkspaceScope/u);
    }
    expect(() => pooled(f, "pool:warm-neutral")).not.toThrow();
    expect(() => pooled(f, "pool:a/b-1")).not.toThrow();
  });

  it("BIND-08: a tenant scope that starts with the reserved pool prefix cannot claim", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    expect(await refused(() => p.claimPooledWorkspace(member, { ownershipScope: "pool:other", sandboxId: "sbx-a" }))).toBe(true);
    expect((await p.listPooledWorkspaces()).map((e) => e.workspaceId)).toContain(member.id);
  });
  it("BIND-09: cleanup recovery of a claimed workspace is refused for the pool and another tenant, and succeeds for the claimant", async () => {
    const f = fresh();
    const member = await claimedThenHandoffFailed(f, "pool-1");
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, POOL))), "pool scope").toBe(true);
    expect(existsSync(member.rootDir), "root kept after the pool's refusal").toBe(true);
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-b"))), "another tenant").toBe(true);
    expect(existsSync(member.rootDir), "root kept after the other tenant's refusal").toBe(true);
    await pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-a"));
    expect(existsSync(member.rootDir), "the claimant's cleanup recovery removed the root").toBe(false);
  });

  it("BIND-10: cleanup recovery after a real crash with the claim bound follows the same rule", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-claim-binding", "bound-then-killed-cleanup");
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, POOL)))).toBe(true);
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-b")))).toBe(true);
    expect(existsSync(member.rootDir)).toBe(true);
    await pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-a"));
    expect(existsSync(member.rootDir)).toBe(false);
  });

  it("BIND-11: a crash between the claim record and the binding is recoverable under the recorded claimant's scope only", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-directory-sync", "claimed-unbound-recover");
    expect(readMarker(f, member)["claimant"], "the crash left the marker unbound").toBeUndefined();
    expect(await refused(() => recover(pooled(f), f, member, POOL)), "pool").toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b")), "tenant-b").toBe(true);
    expect(readMarker(f, member)["claimant"], "a refused scope binds nothing").toBeUndefined();
    const p = pooled(f);
    const owned = await recover(p, f, member, "tenant-a");
    expect(owned.id).toBe(member.id);
    expect(readMarker(f, member)["claimant"]).toEqual({ ownershipScope: "tenant-a", claimKey: "sbx-a" });
    expect(await usable(p, owned)).toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b")), "tenant-b after").toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, POOL)), "pool after").toBe(true);
    const again = await pooled(f).claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(again.id, "the claimant's own retry still hands the same workspace over").toBe(member.id);
  });

  it("BIND-12: a crash between the claim record and the binding is cleaned up under the recorded claimant's scope only", async () => {
    const f = fresh();
    const member = await crashInClaim(f, "after-event-directory-sync", "claimed-unbound-cleanup");
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, POOL)))).toBe(true);
    expect(await refused(() => pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-b")))).toBe(true);
    expect(existsSync(member.rootDir)).toBe(true);
    expect(readMarker(f, member)["claimant"], "a refused scope binds nothing").toBeUndefined();
    await pooled(f).recoverWorkspaceCleanup(member, adoption(f, "tenant-a"));
    expect(existsSync(member.rootDir)).toBe(false);
  });

  it("BIND-13: an unclaimed pool member or an ordinary tenant workspace is never taken by a scope that did not claim it", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    expect(await refused(() => recover(pooled(f), f, member, "tenant-a"))).toBe(true);
    expect(readMarker(f, member)["claimant"]).toBeUndefined();
    const own = await p.createAllocatedWorkspace({ allocationKey: "own-1", ownershipScope: "tenant-x", approvedBaseDir: f.baseDir });
    expect(await refused(() => recover(pooled(f), f, own, "tenant-a"))).toBe(true);
    expect(readMarker(f, own)["claimant"]).toBeUndefined();
  });

  it("BIND-14: on the SAME instance that holds the pool's unrotated handle after a failed bind or handoff, the pool scope's cleanup recovery is refused and the claimant's succeeds", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    // The creating instance stays alive: its registry holds the pool's handle, and the handoff (rotation) throws.
    vi.spyOn(p as unknown as { rotateClaimedHandle(): unknown }, "rotateClaimedHandle").mockImplementationOnce(() => { throw new Error("handoff interrupted"); });
    await expect(p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" })).rejects.toThrow("handoff interrupted");
    // Leave the marker unbound, as when the bind itself threw after the durable claim event.
    const file = markerPath(f, member);
    const { claimant: _bound, ...unbound } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, `${JSON.stringify(unbound)}\n`);
    expect(await refused(() => p.recoverWorkspaceCleanup(member, adoption(f, POOL))), "pool scope, same instance").toBe(true);
    expect(existsSync(member.rootDir), "root kept after the pool's refusal").toBe(true);
    await p.recoverWorkspaceCleanup(member, adoption(f, "tenant-a"));
    expect(existsSync(member.rootDir), "the claimant's cleanup recovery removed the root").toBe(false);
  });

  it("BIND-15: on one instance, a retry of the claim after the record already names the claimant keeps the first handle valid (no second handle)", async () => {
    const f = fresh();
    const p = pooled(f);
    const member = await neutral(p, f, "pool-1");
    vi.spyOn(p as unknown as { rotateClaimedHandle(): unknown }, "rotateClaimedHandle").mockImplementationOnce(() => { throw new Error("handoff interrupted"); });
    await expect(p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" })).rejects.toThrow("handoff interrupted");
    // A same-instance recovery leaves the live record naming the claimant while the pool's handle is still the registered one.
    const record = (p as unknown as { created: Map<string, { durableOwnership: object; poolClaimed?: boolean; workspace: SandboxWorkspace }> }).created.get(member.id)!;
    record.durableOwnership = { ...record.durableOwnership, claimant: { ownershipScope: "tenant-a", claimKey: "sbx-a" } };
    const registered = record.workspace;
    const again = await p.claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-a" });
    expect(again, "the retry returns the existing handle, not a second one").toBe(registered);
    expect(record.workspace, "the registered handle was not replaced").toBe(registered);
    expect(await usable(p, registered), "the first handle stays valid").toBe(true);
  });

  // Pins today's behaviour (no change): the call site (managed-sandbox/adopt.ts) passes the TENANT id as ownershipScope and the
  // sandbox id as claimKey, and recovery decides on ownershipScope alone, so the tenant is the unit of one owner.
  it("BIND-16-scope-unit: recovery under a tenant scope serves any sandbox of that tenant (claimKey is not compared), while a second claim stays refused", async () => {
    const f = fresh();
    const member = await claimedThenHandoffFailed(f, "pool-1");
    expect(await refused(() => pooled(f).claimPooledWorkspace(member, { ownershipScope: "tenant-a", sandboxId: "sbx-other" })), "a different sandbox's claim of the same tenant").toBe(true);
    expect(await refused(() => recover(pooled(f), f, member, "tenant-b"))).toBe(true);
    const owned = await recover(pooled(f), f, member, "tenant-a");
    expect(owned.id, "tenant scope alone recovers; there is no claimKey input to recover").toBe(member.id);
  });
});
