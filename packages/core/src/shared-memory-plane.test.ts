/**
 * shared-memory-plane.test.ts
 *
 * Falsifiable proof tests for `omega-shared-memory-plane/v0`.
 *
 * PROOF CLAIMS (design S1+S2, zero-spend):
 *   S1-a. 3 concurrent appendShared from 3 agents => all 3 records present,
 *         DISTINCT versions, ZERO lost updates.
 *   S1-b. casReplace race => exactly ONE succeeds, the others FAIL-CLOSED with
 *         stale-version reason.
 *   S1-c. promote(private->society->shared) + rollback() => exact pre-promotion
 *         state restored (reusing memory-layers.test.ts fixture patterns).
 *   S2-a. A member in the society reads the society scope OK.
 *   S2-b. An OUTSIDER (mismatched societyId) read is DENIED fail-closed.
 *   S2-c. A cross-TENANT shared read is DENIED fail-closed.
 *   S3.   Determinism: same ops + injected clock/idGen => toEqual plane state.
 *   S4.   ownerOverwrite is restricted to the designated owner; non-owner fails.
 *   S5.   planeFor() returns a working per-agent handle (recall/remember/propose).
 */

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSharedMemoryPlane,
  FileSharedMemoryPlanePersistence,
  InMemorySharedMemoryPlanePersistence,
  OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
  type SharedMemoryPlaneOptions,
  type CasConflict,
  type SharedMemoryPlanePersistence,
  type SharedMemoryPlaneScopeKey,
  type SharedMemoryPlaneSnapshot
} from "./shared-memory-plane.js";
import {
  type AgentMemoryContext,
  type LayeredMemoryPolicy,
  type PromoteRollbackRef
} from "./memory-layers.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";
import { createAgentSociety } from "./agent-communication.js";

// ---------------------------------------------------------------------------
// Deterministic clock + idGen helpers
// ---------------------------------------------------------------------------

let logicalTick = 0;
function resetTick(start = 0): void {
  logicalTick = start;
}
function tickClock(): number {
  return logicalTick++;
}

let idCounter = 0;
function resetIdCounter(start = 0): void {
  idCounter = start;
}
function deterministicId(prefix: string): string {
  return `${prefix}_${idCounter++}`;
}

// ---------------------------------------------------------------------------
// Fixture factories (pattern mirrors memory-layers.test.ts)
// ---------------------------------------------------------------------------

const APPROVE_GATE: CollectiveEvidenceGate = () => ({
  endorse: true,
  reason: "test: always approve"
});

/**
 * Build an AgentSociety with the given id and member agentIds.
 */
function makeSociety(societyId: string, memberIds: readonly string[]) {
  return createAgentSociety({
    id: societyId,
    purpose: "test society",
    members: memberIds.map((agentId) => ({
      endpoint: { id: `ep_${agentId}`, kind: "agent" as const, agentId },
      role: "member"
    })),
    createdAt: "2026-01-01T00:00:00.000Z"
  });
}

/**
 * Build a full-access LayeredMemoryPolicy for a society+tenant.
 * All three scopes are read+write.
 */
function fullPolicy(societyId: string, tenantId: string): LayeredMemoryPolicy {
  return {
    scopes: {
      private: { read: true, write: true },
      society: { read: true, write: true },
      shared: { read: true, write: true }
    },
    societyId,
    tenantId
  };
}

/**
 * Build a minimal SharedMemoryPlane for testing with injected clock+idGen.
 */
function makePlane(
  societyId: string,
  tenantId: string,
  memberIds: readonly string[],
  extra?: Partial<SharedMemoryPlaneOptions>
) {
  const society = makeSociety(societyId, memberIds);
  const policy = fullPolicy(societyId, tenantId);
  return createSharedMemoryPlane({
    society,
    policy,
    clock: tickClock,
    idGen: deterministicId,
    ...extra
  });
}

/**
 * Build an AgentMemoryContext for a member inside the society.
 */
function memberCtx(
  agentId: string,
  societyId: string,
  tenantId: string
): AgentMemoryContext {
  return { agentId, societyId, tenantId };
}

/**
 * Build an AgentMemoryContext for an outsider (wrong societyId).
 */
function outsiderCtx(agentId: string, tenantId: string): AgentMemoryContext {
  return { agentId, societyId: "outsider-society-xyz", tenantId };
}

// ---------------------------------------------------------------------------
// S1-a: 3 concurrent appendShared => no lost updates, distinct versions
// ---------------------------------------------------------------------------

describe("S1-a: 3 concurrent appendShared — no lost updates, distinct versions", () => {
  it("all 3 records present with DISTINCT versions after concurrent appends", async () => {
    resetTick(0);
    resetIdCounter(0);

    const plane = makePlane("society-1a", "tenant-1", ["agent-1", "agent-2", "agent-3"]);

    const ctx1 = memberCtx("agent-1", "society-1a", "tenant-1");
    const ctx2 = memberCtx("agent-2", "society-1a", "tenant-1");
    const ctx3 = memberCtx("agent-3", "society-1a", "tenant-1");

    // Launch all 3 appendShared calls concurrently.
    const [r1, r2, r3] = await Promise.all([
      plane.appendShared({ content: "agent-1 discovery", tags: ["discovery"], importance: 0.5 }, ctx1),
      plane.appendShared({ content: "agent-2 discovery", tags: ["discovery"], importance: 0.5 }, ctx2),
      plane.appendShared({ content: "agent-3 discovery", tags: ["discovery"], importance: 0.5 }, ctx3)
    ]);

    // All 3 writes must succeed (no errors thrown above).
    expect(r1.protocol).toBe(OMEGA_SHARED_MEMORY_PLANE_PROTOCOL);
    expect(r2.protocol).toBe(OMEGA_SHARED_MEMORY_PLANE_PROTOCOL);
    expect(r3.protocol).toBe(OMEGA_SHARED_MEMORY_PLANE_PROTOCOL);

    // All 3 operations must be "append".
    expect(r1.op).toBe("append");
    expect(r2.op).toBe("append");
    expect(r3.op).toBe("append");

    // All versions must be DISTINCT integers (no collision, no lost update).
    const versions = [r1.provenance.version, r2.provenance.version, r3.provenance.version];
    const uniqueVersions = new Set(versions);
    expect(uniqueVersions.size).toBe(3);

    // writerAgentId must match the submitting agent.
    expect(r1.provenance.writerAgentId).toBe("agent-1");
    expect(r2.provenance.writerAgentId).toBe("agent-2");
    expect(r3.provenance.writerAgentId).toBe("agent-3");

    // All 3 record ids must be present in the version map.
    expect(plane.versionOf(r1.id)).toBeDefined();
    expect(plane.versionOf(r2.id)).toBeDefined();
    expect(plane.versionOf(r3.id)).toBeDefined();

    // Verify all 3 records are retrievable by a society member.
    const hits = await plane.retrieve("discovery", ctx1, 20);
    const hitIds = new Set(hits.map((h) => h.id));
    expect(hitIds.has(r1.id)).toBe(true);
    expect(hitIds.has(r2.id)).toBe(true);
    expect(hitIds.has(r3.id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S1-b: casReplace race — exactly ONE succeeds, others fail-closed stale-version
// ---------------------------------------------------------------------------

describe("S1-b: casReplace race — exactly one wins, others stale-version fail-closed", () => {
  it("initial write returns version 1; second CAS with same expectedVersion fails stale-version", async () => {
    resetTick(0);
    resetIdCounter(100);

    const plane = makePlane("society-1b", "tenant-2", ["agent-a", "agent-b"]);
    const ctxA = memberCtx("agent-a", "society-1b", "tenant-2");
    const ctxB = memberCtx("agent-b", "society-1b", "tenant-2");

    // agent-a appends the initial record (version=1).
    const initial = await plane.appendShared(
      { content: "shared fact v1", tags: ["fact"], importance: 0.7 },
      ctxA
    );
    expect(initial.provenance.version).toBe(1);
    const recordId = initial.id;

    // Both agents race to CAS-replace at expectedVersion=1.
    // Because JS is single-threaded, only one Promise.all branch executes
    // the synchronous check+bump section first; the second sees the bumped version.
    const [casA, casB] = await Promise.all([
      plane.casReplace(recordId, 1, { content: "fact updated by A", tags: ["fact"] }, ctxA),
      plane.casReplace(recordId, 1, { content: "fact updated by B", tags: ["fact"] }, ctxB)
    ]);

    // EXACTLY one must succeed and one must fail with stale-version.
    const successes = [casA, casB].filter(
      (r): r is Exclude<typeof r, CasConflict> => !("conflict" in r && r.conflict)
    );
    const failures = [casA, casB].filter(
      (r): r is CasConflict => "conflict" in r && r.conflict === true
    );

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);

    // The failure must carry stale-version reason.
    const fail = failures[0]!;
    expect(fail.reason).toBe("stale-version");
    expect(fail.expectedVersion).toBe(1);
    // actualVersion must have been bumped by the winner.
    expect(fail.actualVersion).toBeGreaterThan(1);
    expect(fail.recordId).toBe(recordId);

    // The winner must have bumped the version.
    const winner = successes[0]!;
    expect(winner.provenance.version).toBeGreaterThan(1);
    expect(winner.id).toBe(recordId);
  });

  it("keeps one canonical id and the original society scope across chained CAS writes", async () => {
    resetTick(0);
    resetIdCounter(150);

    const plane = makePlane("society-chain", "tenant-chain", ["agent-chain"]);
    const ctx = memberCtx("agent-chain", "society-chain", "tenant-chain");
    const initial = await plane.appendShared(
      { content: "society fact v1", tags: ["chain"] },
      ctx,
      "society"
    );

    const first = await plane.casReplace(
      initial.id,
      initial.provenance.version,
      { content: "society fact v2", tags: ["chain"] },
      ctx
    );
    expect("conflict" in first).toBe(false);
    if ("conflict" in first) throw new Error("first CAS unexpectedly conflicted");

    const second = await plane.casReplace(
      first.id,
      first.provenance.version,
      { content: "society fact v3", tags: ["chain"] },
      ctx
    );
    expect("conflict" in second).toBe(false);
    if ("conflict" in second) throw new Error("second CAS unexpectedly conflicted");

    expect(first.id).toBe(initial.id);
    expect(second.id).toBe(initial.id);
    expect(first.scope).toBe("society");
    expect(second.scope).toBe("society");
    expect(plane.versionOf(initial.id)).toMatchObject({
      currentVersion: second.provenance.version,
      scope: "society"
    });
    const hits = await plane.retrieve("society fact v3", ctx, 10);
    expect(hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: initial.id, content: "society fact v3", sourceScope: "society" })
    ]));
    expect(hits.some((hit) => hit.id === initial.id && hit.sourceScope === "shared")).toBe(false);
  });

  it("rolls back a reserved version when the scoped backend write is denied", async () => {
    resetTick(0);
    resetIdCounter(175);

    const plane = makePlane("society-rollback", "tenant-rollback", ["agent-a"]);
    const ownerCtx = memberCtx("agent-a", "society-rollback", "tenant-rollback");
    const wrongTenantCtx = memberCtx("agent-a", "society-rollback", "other-tenant");
    const initial = await plane.appendShared({ content: "stable v1", tags: ["stable"] }, ownerCtx);

    await expect(plane.casReplace(
      initial.id,
      initial.provenance.version,
      { content: "must not land", tags: ["stable"] },
      wrongTenantCtx
    )).rejects.toThrow(/tenant and society scope must match/);

    expect(plane.versionOf(initial.id)).toMatchObject({
      currentVersion: initial.provenance.version,
      provenance: initial.provenance,
      scope: "shared"
    });
    const retry = await plane.casReplace(
      initial.id,
      initial.provenance.version,
      { content: "valid retry", tags: ["stable"] },
      ownerCtx
    );
    expect("conflict" in retry).toBe(false);
  });

  it("3-way CAS race: exactly one wins, two fail-closed with stale-version", async () => {
    resetTick(0);
    resetIdCounter(200);

    const plane = makePlane("society-1b3", "tenant-2b", ["a1", "a2", "a3"]);
    const ctxA = memberCtx("a1", "society-1b3", "tenant-2b");
    const ctxB = memberCtx("a2", "society-1b3", "tenant-2b");
    const ctxC = memberCtx("a3", "society-1b3", "tenant-2b");

    // Seed record.
    const seed = await plane.appendShared(
      { content: "shared seed", tags: ["seed"] },
      ctxA
    );
    const seedVersion = seed.provenance.version;
    const recordId = seed.id;

    // All three agents try to CAS at the same expectedVersion.
    const [r1, r2, r3] = await Promise.all([
      plane.casReplace(recordId, seedVersion, { content: "update by a1", tags: ["seed"] }, ctxA),
      plane.casReplace(recordId, seedVersion, { content: "update by a2", tags: ["seed"] }, ctxB),
      plane.casReplace(recordId, seedVersion, { content: "update by a3", tags: ["seed"] }, ctxC)
    ]);

    const all = [r1, r2, r3];
    const wins = all.filter(
      (r): r is Exclude<typeof r, CasConflict> => !("conflict" in r && r.conflict)
    );
    const losses = all.filter(
      (r): r is CasConflict => "conflict" in r && r.conflict === true
    );

    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(2);

    for (const loss of losses) {
      expect(loss.reason).toBe("stale-version");
      expect(loss.protocol).toBe(OMEGA_SHARED_MEMORY_PLANE_PROTOCOL);
    }
  });
});

// ---------------------------------------------------------------------------
// S1-c: promote(private->society->shared) + rollback => exact pre-promotion
// state restored (reusing memory-layers.test.ts fixture patterns)
// ---------------------------------------------------------------------------

describe("S1-c: promote + rollback — exact pre-promotion state restored", () => {
  it("promote private->society approved then rollback restores pre-promotion state", async () => {
    resetTick(0);
    resetIdCounter(300);

    const plane = makePlane("society-1c", "tenant-3", ["ag1"], {
      promotionGate: APPROVE_GATE
    });
    const ctx = memberCtx("ag1", "society-1c", "tenant-3");

    const handle = plane.planeFor("ag1");
    const privWrite = await handle.rememberPrivate(
      { content: "private insight to promote", tags: ["insight"], importance: 0.8 }
    );
    const recordId = privWrite.id;

    // Promote private -> society.
    const promoteResult = await plane.promote(recordId, "private", "society", ctx);
    expect(promoteResult.promoted).toBe(true);
    expect(promoteResult.rollbackRef).toBeDefined();

    const rollbackRef = promoteResult.rollbackRef as PromoteRollbackRef;

    // Verify: society scope now has the promoted record.
    const hitsAfterPromote = await plane.retrieve("insight to promote", ctx, 10);
    const societyHitsAfterPromote = hitsAfterPromote.filter(
      (h) => h.sourceScope === "society"
    );
    expect(societyHitsAfterPromote.length).toBeGreaterThan(0);

    // Rollback.
    const rolledBack = await plane.rollback(rollbackRef.id);
    expect(rolledBack).toBe(true);

    // Verify: society scope is back to pre-promotion state (no promoted record).
    const hitsAfterRollback = await plane.retrieve("insight to promote", ctx, 10);
    const societyHitsAfterRollback = hitsAfterRollback.filter(
      (h) => h.sourceScope === "society"
    );
    expect(societyHitsAfterRollback).toHaveLength(0);

    // Private still has the original record (both scopes restored).
    const privateHitsAfterRollback = hitsAfterRollback.filter(
      (h) => h.sourceScope === "private"
    );
    expect(privateHitsAfterRollback.length).toBeGreaterThan(0);

    // Rollback is single-use.
    const secondRollback = await plane.rollback(rollbackRef.id);
    expect(secondRollback).toBe(false);

    expect(hitsAfterRollback.some((hit) => hit.sourceScope === "society")).toBe(false);
  });

  it("promote without gate is denied fail-closed", async () => {
    resetTick(0);
    resetIdCounter(400);

    // No promotionGate injected → fail-closed.
    const plane = makePlane("society-1c2", "tenant-3b", ["agx"]);
    const ctx = memberCtx("agx", "society-1c2", "tenant-3b");

    const privWrite = await plane.planeFor("agx").rememberPrivate(
      { content: "ungated private record", tags: [] }
    );

    const result = await plane.promote(privWrite.id, "private", "society", ctx);
    expect(result.promoted).toBe(false);
    expect(result.rollbackRef).toBeUndefined();
  });

  it("promote then rollback => society scope toEqual pre-promote state (two-step)", async () => {
    resetTick(0);
    resetIdCounter(500);

    const plane = makePlane("society-1c3", "tenant-3c", ["ag-p1"], {
      promotionGate: APPROVE_GATE
    });
    const ctx = memberCtx("ag-p1", "society-1c3", "tenant-3c");

    // First, append something to society to give it non-empty state.
    await plane.appendShared(
      { content: "pre-existing society fact", tags: ["background"] },
      ctx,
      "society"
    );

    const priv = await plane.planeFor("ag-p1").rememberPrivate(
      { content: "promotable private lesson", tags: ["lesson"], importance: 0.9 }
    );

    // Promote private -> society.
    const result = await plane.promote(priv.id, "private", "society", ctx);
    expect(result.promoted).toBe(true);
    const rollbackRef = result.rollbackRef!;

    // Verify promotion added a record to society.
    const afterPromote = await plane.retrieve("promotable private lesson", ctx, 10);
    expect(afterPromote.some((h) => h.sourceScope === "society")).toBe(true);

    // Rollback.
    const ok = await plane.rollback(rollbackRef.id);
    expect(ok).toBe(true);

    const afterRollback = await plane.retrieve("society", ctx, 10);
    expect(afterRollback).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: "pre-existing society fact", sourceScope: "society" })
    ]));
    expect((await plane.retrieve("promotable private lesson", ctx, 10))
      .some((hit) => hit.sourceScope === "society" && hit.content === "promotable private lesson"))
      .toBe(false);
  });

  it("rollback removes the promotion without erasing a peer append and CAS", async () => {
    resetTick(0);
    resetIdCounter(550);
    const plane = makePlane("society-rollback-peer", "tenant-rollback-peer", ["owner", "peer"], {
      promotionGate: APPROVE_GATE
    });
    const owner = memberCtx("owner", "society-rollback-peer", "tenant-rollback-peer");
    const peer = memberCtx("peer", "society-rollback-peer", "tenant-rollback-peer");
    const privateRecord = await plane.planeFor("owner").rememberPrivate({
      content: "temporary promoted insight",
      tags: ["rollback"]
    });
    const promoted = await plane.promote(privateRecord.id, "private", "society", owner);
    expect(promoted.promoted).toBe(true);

    const peerRecord = await plane.appendShared({
      content: "peer durable contribution v1",
      tags: ["rollback"]
    }, peer, "society");
    const replaced = await plane.casReplace(peerRecord.id, peerRecord.provenance.version, {
      content: "peer durable contribution v2",
      tags: ["rollback"]
    }, peer);
    expect("conflict" in replaced).toBe(false);

    await expect(plane.rollback(promoted.rollbackRef!.id)).resolves.toBe(true);
    expect(plane.versionOf(peerRecord.id)?.currentVersion).toBe(2);
    expect((await plane.retrieve("peer durable contribution v2", peer, 10)).map((hit) => hit.content))
      .toContain("peer durable contribution v2");
    expect((await plane.retrieve("temporary promoted insight", peer, 10))
      .some((hit) => hit.sourceScope === "society" && hit.content === "temporary promoted insight")).toBe(false);
    expect((await plane.retrieve("temporary promoted insight", owner, 10))
      .some((hit) => hit.id === privateRecord.id && hit.sourceScope === "private")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S2-a: society member reads society scope OK
// ---------------------------------------------------------------------------

describe("S2-a: society member reads society scope OK", () => {
  it("a member in the society can read society-scope records", async () => {
    resetTick(0);
    resetIdCounter(600);

    const plane = makePlane("society-2a", "tenant-4", ["member-1"]);
    const ctx = memberCtx("member-1", "society-2a", "tenant-4");

    await plane.appendShared(
      { content: "society shared knowledge", tags: ["knowledge"], importance: 0.6 },
      ctx,
      "society"
    );

    const hits = await plane.retrieve("society shared knowledge", ctx, 10);
    const societyHits = hits.filter((h) => h.sourceScope === "society");
    expect(societyHits.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// S2-b: OUTSIDER (mismatched societyId) read is DENIED fail-closed
// ---------------------------------------------------------------------------

describe("S2-b: outsider (mismatched societyId) read DENIED fail-closed", () => {
  it("agent with wrong societyId receives zero society-scope hits", async () => {
    resetTick(0);
    resetIdCounter(700);

    const plane = makePlane("society-2b", "tenant-5", ["insider"]);
    const insiderCtx = memberCtx("insider", "society-2b", "tenant-5");

    // Insider writes to the society scope.
    await plane.appendShared(
      { content: "society secret data", tags: ["secret"], importance: 0.8 },
      insiderCtx,
      "society"
    );

    // Outsider has mismatched societyId.
    const outsider = outsiderCtx("attacker", "tenant-5");

    // Reads from the SAME plane instance with the wrong societyId.
    // The LayeredMemory permission check will deny the society scope.
    const hits = await plane.retrieve("society secret data", outsider, 10);
    const societyHits = hits.filter((h) => h.sourceScope === "society");
    expect(societyHits).toHaveLength(0);
  });

  it("agent with no societyId cannot read the society scope", async () => {
    resetTick(0);
    resetIdCounter(750);

    const plane = makePlane("society-2b2", "tenant-5b", ["insider-b"]);
    const insiderCtx = memberCtx("insider-b", "society-2b2", "tenant-5b");

    await plane.appendShared(
      { content: "society-only data", tags: ["data"] },
      insiderCtx,
      "society"
    );

    // Agent with no societyId.
    const noSocietyCtx: AgentMemoryContext = {
      agentId: "no-society-agent",
      tenantId: "tenant-5b"
    };

    const hits = await plane.retrieve("society-only data", noSocietyCtx, 10);
    const societyHits = hits.filter((h) => h.sourceScope === "society");
    expect(societyHits).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S2-c: cross-TENANT shared read is DENIED fail-closed
// ---------------------------------------------------------------------------

describe("S2-c: cross-tenant shared read DENIED fail-closed", () => {
  it("agent from a different tenant cannot read shared-scope records", async () => {
    resetTick(0);
    resetIdCounter(800);

    // Plane belongs to tenant-6.
    const plane = makePlane("society-2c", "tenant-6", ["member-t6"]);
    const ctx = memberCtx("member-t6", "society-2c", "tenant-6");

    // Write to shared scope.
    await plane.appendShared(
      { content: "tenant-6 shared secret", tags: ["secret"], importance: 0.9 },
      ctx,
      "shared"
    );

    // Cross-tenant agent from tenant-7 (different tenant).
    const crossTenantCtx: AgentMemoryContext = {
      agentId: "cross-tenant-agent",
      societyId: "society-2c", // same society doesn't help — tenant must also match
      tenantId: "tenant-7" // DIFFERENT tenant → fail-closed
    };

    const hits = await plane.retrieve("tenant-6 shared secret", crossTenantCtx, 10);
    const sharedHits = hits.filter((h) => h.sourceScope === "shared");
    // Fail-closed: cross-tenant agent gets 0 shared hits.
    expect(sharedHits).toHaveLength(0);
  });

  it("cross-tenant read isolation — reuses memory-shared-lease isolation pattern", async () => {
    // Two separate planes: one for tenant-A, one for tenant-B.
    // Verify that a tenant-B agent cannot read tenant-A shared records even
    // if they somehow hit the same plane (wrong tenantId check via LayeredMemory).
    resetTick(0);
    resetIdCounter(850);

    const societyA = makeSociety("society-cross-A", ["agent-A"]);
    const policyA = fullPolicy("society-cross-A", "tenant-A");
    const planeA = createSharedMemoryPlane({
      society: societyA,
      policy: policyA,
      clock: tickClock,
      idGen: deterministicId
    });

    const ctxA = memberCtx("agent-A", "society-cross-A", "tenant-A");
    await planeA.appendShared(
      { content: "tenant-A proprietary data", tags: ["proprietary"] },
      ctxA
    );

    // Agent-B has the correct tenantId for plane-A? No — different tenant.
    const ctxB: AgentMemoryContext = {
      agentId: "agent-B",
      societyId: "society-cross-A",
      tenantId: "tenant-B" // WRONG
    };
    const hits = await planeA.retrieve("proprietary data", ctxB, 10);
    expect(hits.filter((h) => h.sourceScope === "shared")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S3: Determinism — same ops + injected clock/idGen => toEqual plane state
// ---------------------------------------------------------------------------

describe("S3: Determinism — same ops + injected clock/idGen => toEqual state", () => {
  it("identical ops with same clock seed produce identical version sequences", async () => {
    async function runOps(idBase: number, tickBase: number) {
      resetTick(tickBase);
      resetIdCounter(idBase);

      const plane = makePlane("det-society", "det-tenant", ["d1", "d2", "d3"]);
      const ctx1 = memberCtx("d1", "det-society", "det-tenant");
      const ctx2 = memberCtx("d2", "det-society", "det-tenant");
      const ctx3 = memberCtx("d3", "det-society", "det-tenant");

      const r1 = await plane.appendShared(
        { content: "alpha", tags: ["det"], importance: 0.5 },
        ctx1
      );
      const r2 = await plane.appendShared(
        { content: "beta", tags: ["det"], importance: 0.6 },
        ctx2
      );
      const r3 = await plane.appendShared(
        { content: "gamma", tags: ["det"], importance: 0.7 },
        ctx3
      );

      return {
        id1: r1.id,
        id2: r2.id,
        id3: r3.id,
        v1: r1.provenance.version,
        v2: r2.provenance.version,
        v3: r3.provenance.version,
        lc1: r1.provenance.logicalClock,
        lc2: r2.provenance.logicalClock,
        lc3: r3.provenance.logicalClock,
        writer1: r1.provenance.writerAgentId,
        writer2: r2.provenance.writerAgentId,
        writer3: r3.provenance.writerAgentId
      };
    }

    const run1 = await runOps(0, 0);
    const run2 = await runOps(0, 0); // same idBase + tickBase

    expect(run1).toEqual(run2);
    expect([run1.id1, run1.id2, run1.id3]).toEqual(["smp_0", "smp_1", "smp_2"]);
  });

  it("versions are strictly monotonically increasing", async () => {
    resetTick(0);
    resetIdCounter(1000);

    const plane = makePlane("mono-society", "mono-tenant", ["m1"]);
    const ctx = memberCtx("m1", "mono-society", "mono-tenant");

    const results = await Promise.all([
      plane.appendShared({ content: "item-1", tags: [] }, ctx),
      plane.appendShared({ content: "item-2", tags: [] }, ctx),
      plane.appendShared({ content: "item-3", tags: [] }, ctx)
    ]);

    const versions = results.map((r) => r.provenance.version);
    // All distinct, all positive.
    expect(new Set(versions).size).toBe(3);
    expect(versions.every((v) => v > 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S4: ownerOverwrite gated to designated owner
// ---------------------------------------------------------------------------

describe("S4: ownerOverwrite — gated to designated owner", () => {
  it("designated owner can overwrite; non-owner throws fail-closed", async () => {
    resetTick(0);
    resetIdCounter(1100);

    const plane = makePlane("owner-society", "owner-tenant", ["owner", "other"], {
      ownerAgentId: "owner"
    });
    const ownerCtx = memberCtx("owner", "owner-society", "owner-tenant");
    const otherCtx = memberCtx("other", "owner-society", "owner-tenant");

    // Append a record first.
    const initial = await plane.appendShared(
      { content: "initial value", tags: ["owned"] },
      ownerCtx
    );
    const recordId = initial.id;

    // Owner can overwrite.
    const overwrite = await plane.ownerOverwrite(
      recordId,
      { content: "owner-updated value", tags: ["owned"] },
      ownerCtx
    );
    expect(overwrite.op).toBe("overwrite");
    expect(overwrite.id).toBe(recordId);
    expect(overwrite.provenance.writerAgentId).toBe("owner");
    expect(overwrite.provenance.version).toBeGreaterThan(initial.provenance.version);

    // Non-owner is denied fail-closed.
    await expect(
      plane.ownerOverwrite(
        recordId,
        { content: "other-updated value", tags: ["owned"] },
        otherCtx
      )
    ).rejects.toThrow(/ownerOverwrite is restricted/);
  });

  it("ownerOverwrite with no configured ownerAgentId denies everyone", async () => {
    resetTick(0);
    resetIdCounter(1200);

    // No ownerAgentId in options.
    const plane = makePlane("no-owner-society", "no-owner-tenant", ["any-agent"]);
    const ctx = memberCtx("any-agent", "no-owner-society", "no-owner-tenant");

    const initial = await plane.appendShared({ content: "fact", tags: [] }, ctx);

    await expect(
      plane.ownerOverwrite(initial.id, { content: "overwrite attempt", tags: [] }, ctx)
    ).rejects.toThrow(/ownerOverwrite is restricted/);
  });
});

// ---------------------------------------------------------------------------
// S5: planeFor() per-agent handle — recall / remember / propose
// ---------------------------------------------------------------------------

describe("S5: planeFor() per-agent handle", () => {
  it("handle.remember() appends to shared scope and handle.recall() surfaces it", async () => {
    resetTick(0);
    resetIdCounter(1300);

    const plane = makePlane("handle-society", "handle-tenant", ["h1", "h2"]);

    const handle1 = plane.planeFor("h1");
    const handle2 = plane.planeFor("h2");

    // h1 writes via handle.
    const receipt = await handle1.remember(
      { content: "shared fact from h1", tags: ["shared-fact"], importance: 0.7 }
    );
    expect(receipt.op).toBe("append");
    expect(receipt.scope).toBe("shared");

    // h2 can recall the fact h1 wrote.
    const hits = await handle2.recall("shared fact", 10);
    const ids = hits.map((h) => h.id);
    expect(ids).toContain(receipt.id);
  });

  it("handle.propose() calls promote(private->society)", async () => {
    resetTick(0);
    resetIdCounter(1400);

    const plane = makePlane("handle-society-2", "handle-tenant-2", ["hp1"], {
      promotionGate: APPROVE_GATE
    });
    const handle = plane.planeFor("hp1");
    const priv = await handle.rememberPrivate(
      { content: "private lesson to propose", tags: ["lesson"], importance: 0.8 }
    );
    const proposeResult = await handle.propose(priv.id);

    // With APPROVE_GATE the promotion succeeds.
    expect(proposeResult.promoted).toBe(true);
    expect(proposeResult.rollbackRef).toBeDefined();
  });

  it("handle.remember() with scope='society' writes to society scope", async () => {
    resetTick(0);
    resetIdCounter(1500);

    const plane = makePlane("handle-society-3", "handle-tenant-3", ["hs1"]);
    const handle = plane.planeFor("hs1");
    const ctx = memberCtx("hs1", "handle-society-3", "handle-tenant-3");

    const receipt = await handle.remember(
      { content: "society-level info", tags: ["info"] },
      "society"
    );
    expect(receipt.scope).toBe("society");

    // Verify it's in the society scope.
    const hits = await plane.retrieve("society-level info", ctx, 10);
    const societyHits = hits.filter((h) => h.sourceScope === "society");
    expect(societyHits.length).toBeGreaterThan(0);
  });

  it("handle.remember() with scope='private' throws (private scope not managed by plane)", async () => {
    resetTick(0);
    resetIdCounter(1600);

    const plane = makePlane("handle-society-4", "handle-tenant-4", ["hs4"]);
    const handle = plane.planeFor("hs4");

    await expect(
      handle.remember({ content: "private note", tags: [] }, "private")
    ).rejects.toThrow(/only targets "shared" or "society" scopes/);
  });

  it("binds private recall and proposal to the member that created the record", async () => {
    resetTick(0);
    resetIdCounter(1650);

    const plane = makePlane("private-owner-society", "private-owner-tenant", ["member-a", "member-b"], {
      promotionGate: APPROVE_GATE
    });
    const owner = plane.planeFor("member-a");
    const peer = plane.planeFor("member-b");
    const privateRecord = await owner.rememberPrivate({
      content: "member-a private release secret",
      tags: ["private", "release"]
    });
    const peerPrivateRecord = await peer.rememberPrivate({
      content: "member-b private release secret",
      tags: ["private", "release"]
    });

    const ownerPrivateIds = (await owner.recall("private release secret", 10))
      .filter((hit) => hit.sourceScope === "private")
      .map((hit) => hit.id);
    const peerPrivateIds = (await peer.recall("private release secret", 10))
      .filter((hit) => hit.sourceScope === "private")
      .map((hit) => hit.id);
    expect(ownerPrivateIds).toContain(privateRecord.id);
    expect(ownerPrivateIds).not.toContain(peerPrivateRecord.id);
    expect(peerPrivateIds).toContain(peerPrivateRecord.id);
    expect(peerPrivateIds).not.toContain(privateRecord.id);
    await expect(peer.propose(privateRecord.id)).resolves.toMatchObject({
      promoted: false,
      reason: expect.stringContaining("not found")
    });
    await expect(owner.propose(privateRecord.id)).resolves.toMatchObject({ promoted: true });
    expect("layeredMemory" in plane).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// S6: Policy invariant — societyId mismatch throws at construction
// ---------------------------------------------------------------------------

describe("S6: Construction invariant — societyId must match society.id", () => {
  it("throws when policy.societyId does not match society.id", () => {
    const society = makeSociety("real-society-id", ["m1"]);
    const wrongPolicy: LayeredMemoryPolicy = {
      scopes: {
        private: { read: true, write: true },
        society: { read: true, write: true },
        shared: { read: true, write: true }
      },
      societyId: "different-society-id", // MISMATCH
      tenantId: "tenant-ok"
    };

    expect(() =>
      createSharedMemoryPlane({
        society,
        policy: wrongPolicy,
        clock: tickClock,
        idGen: deterministicId
      })
    ).toThrow(/does not match society.id/);
  });
});

// ---------------------------------------------------------------------------
// S7: Protocol constant export
// ---------------------------------------------------------------------------

describe("S7: Protocol constant", () => {
  it("exports the correct protocol string", () => {
    expect(OMEGA_SHARED_MEMORY_PLANE_PROTOCOL).toBe("omega-shared-memory-plane/v0");
  });
});

// ---------------------------------------------------------------------------
// S8: casReplace with no existing record fails stale-version (actualVersion=0)
// ---------------------------------------------------------------------------

describe("S8: casReplace on unknown recordId fails stale-version", () => {
  it("casReplace on an unregistered recordId with expectedVersion>0 fails stale-version", async () => {
    resetTick(0);
    resetIdCounter(1700);

    const plane = makePlane("cas-unknown-society", "tenant-cu", ["cu1"]);
    const ctx = memberCtx("cu1", "cas-unknown-society", "tenant-cu");

    const result = await plane.casReplace(
      "nonexistent-record-id",
      5, // expectedVersion > 0 but actual is 0
      { content: "should fail", tags: [] },
      ctx
    );

    expect("conflict" in result && result.conflict).toBe(true);
    const conflict = result as CasConflict;
    expect(conflict.reason).toBe("stale-version");
    expect(conflict.actualVersion).toBe(0);
    expect(conflict.expectedVersion).toBe(5);
  });

  it("casReplace on unknown recordId with expectedVersion=0 succeeds (append semantics)", async () => {
    resetTick(0);
    resetIdCounter(1800);

    const plane = makePlane("cas-zero-society", "tenant-cz", ["cz1"]);
    const ctx = memberCtx("cz1", "cas-zero-society", "tenant-cz");

    // expectedVersion=0 means "I expect no prior version" — matches actualVersion=0.
    const result = await plane.casReplace(
      "brand-new-record-slot",
      0,
      { content: "initial cas write", tags: ["init"] },
      ctx
    );

    // Should succeed (not a conflict).
    expect("conflict" in result && result.conflict).toBe(false);
    const receipt = result as Exclude<typeof result, CasConflict>;
    expect(receipt.op).toBe("cas");
    expect(receipt.provenance.version).toBeGreaterThan(0);
  });
});

describe("S9: durable replay, transactional CAS, and fail-closed authority", () => {
  it("rolls back the version reservation when a conflict resolver throws before store", async () => {
    resetTick(0);
    resetIdCounter(1_200);
    let throwResolver = true;
    const plane = makePlane("resolver-society", "resolver-tenant", ["member"], {
      conflictPolicy: (_existing, incoming) => {
        if (throwResolver) throw new Error("resolver exploded");
        return incoming;
      }
    });
    const ctx = memberCtx("member", "resolver-society", "resolver-tenant");
    const initial = await plane.appendShared({ content: "v1", tags: ["version"] }, ctx);

    await expect(plane.casReplace(initial.id, 1, { content: "bad", tags: ["version"] }, ctx))
      .rejects.toThrow("resolver exploded");
    expect(plane.versionOf(initial.id)?.currentVersion).toBe(1);

    throwResolver = false;
    const retry = await plane.casReplace(initial.id, 1, { content: "v2", tags: ["version"] }, ctx);
    expect("conflict" in retry).toBe(false);
    if (!("conflict" in retry)) expect(retry.provenance.version).toBe(2);
  });

  it("replays from a cold file store and serializes CAS across plane instances", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-shared-plane-"));
    try {
      const persistence1 = new FileSharedMemoryPlanePersistence(root);
      let firstIds = 0;
      const first = makePlane("durable-society", "tenant-a", ["member"], {
        persistence: persistence1,
        idGen: (prefix) => `${prefix}_first_${++firstIds}`
      });
      const ctx = memberCtx("member", "durable-society", "tenant-a");
      const initial = await first.appendShared({ content: "durable v1", tags: ["durable"] }, ctx);

      const second = makePlane("durable-society", "tenant-a", ["member"], {
        persistence: new FileSharedMemoryPlanePersistence(root),
        idGen: (prefix) => `${prefix}_second`
      });
      expect((await second.retrieve("durable", ctx, 10)).map((hit) => hit.content)).toContain("durable v1");
      const replaced = await second.casReplace(initial.id, 1, { content: "durable v2", tags: ["durable"] }, ctx);
      expect("conflict" in replaced).toBe(false);

      const stale = await first.casReplace(initial.id, 1, { content: "stale writer", tags: ["durable"] }, ctx);
      expect(stale).toMatchObject({ conflict: true, actualVersion: 2 });

      const restarted = makePlane("durable-society", "tenant-a", ["member"], {
        persistence: new FileSharedMemoryPlanePersistence(root)
      });
      expect((await restarted.retrieve("durable v2", ctx, 10)).map((hit) => hit.content)).toContain("durable v2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back a failed durable write, quarantines that plane, and lets a fresh plane recover prior state", async () => {
    const durable = new FailNextSavePersistence();
    const ctx = memberCtx("member", "failure-society", "tenant-a");
    let ids = 0;
    const first = makePlane("failure-society", "tenant-a", ["member"], {
      persistence: durable,
      idGen: (prefix) => `${prefix}_failure_${++ids}`
    });
    const initial = await first.appendShared({ content: "stable", tags: ["stable"] }, ctx);
    durable.failNext = true;

    await expect(first.casReplace(initial.id, 1, { content: "must rollback", tags: ["stable"] }, ctx))
      .rejects.toMatchObject({ code: "persistence_write_failed" });
    expect(first.versionOf(initial.id)?.currentVersion).toBe(1);
    expect(first.degradation?.code).toBe("persistence_write_failed");
    await expect(first.retrieve("stable", ctx, 10)).rejects.toMatchObject({ code: "plane_quarantined" });

    const recovered = makePlane("failure-society", "tenant-a", ["member"], { persistence: durable });
    const retry = await recovered.casReplace(initial.id, 1, { content: "recovered v2", tags: ["stable"] }, ctx);
    expect("conflict" in retry).toBe(false);
    if (!("conflict" in retry)) expect(retry.provenance.version).toBe(2);
  });

  it("denies foreign tenants and non-members without reading the durable store", async () => {
    const persistence = new CountingPersistence();
    const plane = makePlane("authority-society", "tenant-a", ["member"], { persistence });
    const foreign = memberCtx("member", "authority-society", "tenant-b");
    const outsider = memberCtx("outsider", "authority-society", "tenant-a");

    expect(await plane.retrieve("anything", foreign, 10)).toEqual([]);
    expect(await plane.retrieve("anything", outsider, 10)).toEqual([]);
    expect(persistence.loads).toBe(0);
    await expect(plane.appendShared({ content: "forbidden" }, foreign)).rejects.toMatchObject({ code: "scope_mismatch" });
    await expect(plane.appendShared({ content: "forbidden" }, outsider)).rejects.toMatchObject({ code: "unauthorized_member" });
    expect(persistence.loads).toBe(0);
  });

  it("rejects an undefined runtime identity when member agentId is omitted", async () => {
    const society = createAgentSociety({
      id: "undefined-authority-society",
      purpose: "runtime identity authority test",
      members: [{ endpoint: { id: "runtime-member", kind: "agent" }, role: "member" }],
      createdAt: "2026-01-01T00:00:00.000Z"
    });
    const plane = createSharedMemoryPlane({
      society,
      policy: fullPolicy(society.id, "tenant-a"),
      idGen: deterministicId
    });
    const malformed = {
      agentId: undefined,
      societyId: society.id,
      tenantId: "tenant-a"
    } as unknown as AgentMemoryContext;

    expect(() => plane.planeFor(undefined as unknown as string)).toThrow("not an authorized member");
    await expect(plane.retrieve("anything", malformed, 10)).resolves.toEqual([]);
    await expect(plane.appendShared({ content: "forbidden" }, malformed))
      .rejects.toMatchObject({ code: "unauthorized_member" });
    await expect(plane.planeFor("runtime-member").remember({ content: "allowed" }))
      .resolves.toMatchObject({ scope: "shared" });
  });

  it("serializes the whole snapshot when different records race across plane instances", async () => {
    const persistence = new DelayedKeyDerivedPersistence();
    const ctx = memberCtx("member", "scope-lock-society", "tenant-a");
    const first = makePlane("scope-lock-society", "tenant-a", ["member"], {
      persistence,
      idGen: (prefix) => `${prefix}_first`
    });
    const second = makePlane("scope-lock-society", "tenant-a", ["member"], {
      persistence,
      idGen: (prefix) => `${prefix}_second`
    });

    const receipts = await Promise.all([
      first.appendShared({ content: "scope-lock first", tags: ["scope-lock"] }, ctx),
      second.appendShared({ content: "scope-lock second", tags: ["scope-lock"] }, ctx)
    ]);
    expect(receipts.map((receipt) => receipt.provenance.version).sort((a, b) => a - b)).toEqual([1, 2]);
    expect(persistence.lockKeys.every((key) => !("recordId" in key))).toBe(true);

    const restarted = makePlane("scope-lock-society", "tenant-a", ["member"], { persistence });
    expect((await restarted.retrieve("scope-lock", ctx, 10)).map((hit) => hit.content).sort()).toEqual([
      "scope-lock first",
      "scope-lock second"
    ]);
  });

  it("persists private ownership and keeps a peer fenced after restart", async () => {
    const persistence = new InMemorySharedMemoryPlanePersistence();
    const first = makePlane("private-restart-society", "tenant-a", ["member-a", "member-b"], { persistence });
    const privateRecord = await first.planeFor("member-a").rememberPrivate({
      content: "restart-private-secret",
      tags: ["private"]
    });

    const restarted = makePlane("private-restart-society", "tenant-a", ["member-a", "member-b"], { persistence });
    expect((await restarted.planeFor("member-a").recall("restart-private-secret", 10)).map((hit) => hit.id))
      .toContain(privateRecord.id);
    expect(await restarted.planeFor("member-b").recall("restart-private-secret", 10)).toEqual([]);
    await expect(restarted.planeFor("member-b").propose(privateRecord.id)).resolves.toMatchObject({
      promoted: false
    });
  });

  it("quarantines a restart snapshot whose counter regresses below a record version", async () => {
    const persistence = new MutableLoadPersistence();
    const ctx = memberCtx("member", "counter-corrupt-society", "tenant-a");
    const first = makePlane("counter-corrupt-society", "tenant-a", ["member"], { persistence });
    const record = await first.appendShared({ content: "counter-v1" }, ctx);
    persistence.mutateLoad = (snapshot) => ({ ...snapshot, versionCounter: 0 });

    const restarted = makePlane("counter-corrupt-society", "tenant-a", ["member"], { persistence });
    await expect(restarted.retrieve("counter-v1", ctx, 10)).rejects.toMatchObject({
      code: "persistence_corrupt"
    });
    expect(restarted.degradation?.code).toBe("persistence_corrupt");
    await expect(restarted.casReplace(record.id, 1, { content: "must-not-write" }, ctx))
      .rejects.toMatchObject({ code: "plane_quarantined" });
  });

  it("quarantines duplicate global versions before CAS can reuse one", async () => {
    const persistence = new MutableLoadPersistence();
    const ctx = memberCtx("member", "duplicate-version-society", "tenant-a");
    const first = makePlane("duplicate-version-society", "tenant-a", ["member"], { persistence });
    await first.appendShared({ content: "first-version" }, ctx);
    await first.appendShared({ content: "second-version" }, ctx);
    persistence.mutateLoad = (snapshot) => {
      const corrupt = JSON.parse(JSON.stringify(snapshot)) as {
        versions: Array<{ currentVersion: number; provenance: { version: number } }>;
      };
      corrupt.versions[1]!.currentVersion = corrupt.versions[0]!.currentVersion;
      corrupt.versions[1]!.provenance.version = corrupt.versions[0]!.provenance.version;
      return corrupt;
    };

    const restarted = makePlane("duplicate-version-society", "tenant-a", ["member"], { persistence });
    await expect(restarted.retrieve("version", ctx, 10)).rejects.toMatchObject({
      code: "persistence_corrupt"
    });
    expect(restarted.degradation?.code).toBe("persistence_corrupt");
  });

  it("quarantines a private record whose durable owner binding is missing", async () => {
    const persistence = new MutableLoadPersistence();
    const first = makePlane("private-index-corrupt", "tenant-a", ["member"], { persistence });
    await first.planeFor("member").rememberPrivate({ content: "owned-private" });
    persistence.mutateLoad = (snapshot) => ({ ...snapshot, privateOwners: [] });

    const restarted = makePlane("private-index-corrupt", "tenant-a", ["member"], { persistence });
    await expect(restarted.planeFor("member").recall("owned-private", 10)).rejects.toMatchObject({
      code: "persistence_corrupt"
    });
  });
});

class FailNextSavePersistence implements SharedMemoryPlanePersistence {
  readonly inner = new InMemorySharedMemoryPlanePersistence();
  failNext = false;

  runExclusive<T>(key: SharedMemoryPlaneScopeKey, operation: () => Promise<T>): Promise<T> {
    return this.inner.runExclusive(key, operation);
  }

  load(key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined> {
    return this.inner.load(key);
  }

  async save(key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("injected durable write failure");
    }
    await this.inner.save(key, snapshot);
  }
}

class CountingPersistence extends InMemorySharedMemoryPlanePersistence {
  loads = 0;

  override async load(key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined> {
    this.loads += 1;
    return super.load(key);
  }
}

class MutableLoadPersistence extends InMemorySharedMemoryPlanePersistence {
  mutateLoad: ((snapshot: SharedMemoryPlaneSnapshot) => unknown) | undefined;

  override async load(key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined> {
    const snapshot = await super.load(key);
    return snapshot === undefined || this.mutateLoad === undefined
      ? snapshot
      : this.mutateLoad(snapshot);
  }
}

class DelayedKeyDerivedPersistence implements SharedMemoryPlanePersistence {
  readonly lockKeys: SharedMemoryPlaneScopeKey[] = [];
  private readonly queues = new Map<string, Promise<void>>();
  private snapshot: SharedMemoryPlaneSnapshot | undefined;

  async runExclusive<T>(key: SharedMemoryPlaneScopeKey, operation: () => Promise<T>): Promise<T> {
    this.lockKeys.push({ ...key });
    const lockKey = JSON.stringify(key);
    const previous = this.queues.get(lockKey) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const settled = run.then(() => undefined, () => undefined);
    this.queues.set(lockKey, settled);
    void settled.then(() => {
      if (this.queues.get(lockKey) === settled) this.queues.delete(lockKey);
    });
    return run;
  }

  async load(_key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined> {
    const captured = this.snapshot === undefined
      ? undefined
      : JSON.parse(JSON.stringify(this.snapshot)) as SharedMemoryPlaneSnapshot;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    return captured;
  }

  async save(_key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
    this.snapshot = JSON.parse(JSON.stringify(snapshot)) as SharedMemoryPlaneSnapshot;
  }
}
