import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  createMemoryConflictPolicyReview,
  createMemoryConflictReview,
  createMemoryLink,
  createMemoryRecord,
  filterMemoryRecordsForScopeIdentity,
  memoryRecordVisibleToScopeIdentity,
  planMemoryRecallSearch,
  searchMemoryRecords
} from "@omega/memory/stores";
import { assembleContextPack } from "./index.js";
import type {
  MemoryLink,
  AgentSpec,
  MemoryOperationActor,
  MemoryQuery,
  MemoryRecord
} from "./index.js";

/**
 * Falsifiable critical-path coverage for memory.ts. The four areas exercised are
 * the highest-risk, load-bearing reliability paths: tenant isolation (fail-closed
 * recall), the conflict write-gate policy, retraction + audit, and recall ranking.
 *
 * No model spend: every test feeds deterministic literal records/queries and
 * asserts concrete values, never tautologies.
 */

function makeRecord(overrides: Partial<MemoryRecord> & Pick<MemoryRecord, "scope" | "content">): MemoryRecord {
  const base = createMemoryRecord({
    scope: overrides.scope,
    content: overrides.content,
    tags: overrides.tags ?? [],
    importance: overrides.importance ?? 0.5,
    ...(overrides.kind !== undefined ? { kind: overrides.kind } : {}),
    ...(overrides.ownerId !== undefined ? { ownerId: overrides.ownerId } : {}),
    ...(overrides.orgId !== undefined ? { orgId: overrides.orgId } : {}),
    ...(overrides.workspaceId !== undefined ? { workspaceId: overrides.workspaceId } : {}),
    ...(overrides.agentId !== undefined ? { agentId: overrides.agentId } : {}),
    ...(overrides.sessionId !== undefined ? { sessionId: overrides.sessionId } : {}),
    ...(overrides.metadata !== undefined ? { metadata: overrides.metadata } : {})
  });
  // Allow forcing a deterministic id/timestamps for ranking/recency assertions.
  return {
    ...base,
    ...(overrides.id !== undefined ? { id: overrides.id } : {}),
    ...(overrides.createdAt !== undefined ? { createdAt: overrides.createdAt } : {}),
    ...(overrides.updatedAt !== undefined ? { updatedAt: overrides.updatedAt } : {})
  };
}

describe("memory tenant/scope isolation (fail-closed recall)", () => {
  it("does NOT recall a user-scoped record when the query carries a different ownerId", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "user", ownerId: "alice", content: "alice prefers dark mode", tags: ["preference"] })
    ];
    // Query supplies the WRONG tenant id — the record must be excluded (negative).
    const otherTenant = searchMemoryRecords(records, {
      text: "dark mode",
      scopes: ["user"],
      ownerId: "bob"
    } satisfies MemoryQuery);
    expect(otherTenant).toHaveLength(0);

    // Same query for the matching tenant DOES recall it (positive control).
    const sameTenant = searchMemoryRecords(records, {
      text: "dark mode",
      scopes: ["user"],
      ownerId: "alice"
    } satisfies MemoryQuery);
    expect(sameTenant).toHaveLength(1);
    expect(sameTenant[0]?.record.ownerId).toBe("alice");
  });

  it("fails CLOSED for a user-scoped record when the query omits ownerId entirely", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "user", ownerId: "alice", content: "secret salary figure", tags: ["hr"] })
    ];
    // A missing tenant id must NOT silently leak the record.
    const results = searchMemoryRecords(records, {
      text: "salary",
      scopes: ["user"]
    } satisfies MemoryQuery);
    expect(results).toHaveLength(0);
  });

  it("fails CLOSED across organizations: an org-scoped record is not recalled by another org's query", () => {
    // This guards the previously-fixed cross-tenant fail-OPEN hole where org fell
    // through to `return true` and leaked every org's memory.
    const records: MemoryRecord[] = [
      makeRecord({ scope: "org", orgId: "org_acme", content: "acme quarterly revenue", tags: ["finance"] })
    ];
    const crossOrg = searchMemoryRecords(records, {
      text: "revenue",
      scopes: ["org"],
      orgId: "org_globex"
    } satisfies MemoryQuery);
    expect(crossOrg).toHaveLength(0);

    const sameOrg = searchMemoryRecords(records, {
      text: "revenue",
      scopes: ["org"],
      orgId: "org_acme"
    } satisfies MemoryQuery);
    expect(sameOrg).toHaveLength(1);
    expect(sameOrg[0]?.record.orgId).toBe("org_acme");
  });

  it("fails CLOSED for a workspace-scoped record across workspaces", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "deploy runbook step five", tags: ["ops"] })
    ];
    const otherWs = searchMemoryRecords(records, {
      text: "deploy runbook",
      scopes: ["workspace"],
      workspaceId: "ws_2"
    } satisfies MemoryQuery);
    expect(otherWs).toHaveLength(0);

    const sameWs = searchMemoryRecords(records, {
      text: "deploy runbook",
      scopes: ["workspace"],
      workspaceId: "ws_1"
    } satisfies MemoryQuery);
    expect(sameWs.map((result) => result.record.workspaceId)).toEqual(["ws_1"]);
  });

  it("treats global scope as intentionally shared (fail-open by design)", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "global", content: "the company holiday is december", tags: ["policy"] })
    ];
    // No tenant id at all, yet global knowledge is visible to everyone.
    const results = searchMemoryRecords(records, {
      text: "holiday",
      scopes: ["global"]
    } satisfies MemoryQuery);
    expect(results).toHaveLength(1);
    expect(results[0]?.record.scope).toBe("global");
  });

  it("does not mix tenants when a query spans scopes: only the caller's user record surfaces", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "user", ownerId: "alice", content: "alice owns project orion", tags: ["orion"] }),
      makeRecord({ scope: "user", ownerId: "bob", content: "bob owns project orion", tags: ["orion"] }),
      makeRecord({ scope: "global", content: "project orion is public", tags: ["orion"] })
    ];
    const results = searchMemoryRecords(records, {
      text: "orion",
      scopes: ["user", "global"],
      ownerId: "alice"
    } satisfies MemoryQuery);
    const owners = results.map((result) => result.record.ownerId ?? "<global>").sort();
    // Bob's user record must NEVER appear for alice; global is shared.
    expect(owners).toEqual(["<global>", "alice"]);
    expect(owners).not.toContain("bob");
  });

  it("fails CLOSED for session-scoped records when sessionId is missing or different", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "session", sessionId: "session-a", content: "private session continuity value" })
    ];

    expect(searchMemoryRecords(records, { text: "continuity", scopes: ["session"] })).toHaveLength(0);
    expect(
      searchMemoryRecords(records, { text: "continuity", scopes: ["session"], sessionId: "session-b" })
    ).toHaveLength(0);
    expect(
      searchMemoryRecords(records, { text: "continuity", scopes: ["session"], sessionId: "session-a" })
    ).toHaveLength(1);
  });

  it("memoryRecordVisibleToScopeIdentity mirrors recall: excludes a record for a non-matching identity", () => {
    const record = makeRecord({ scope: "org", orgId: "org_acme", content: "acme secret" });
    expect(memoryRecordVisibleToScopeIdentity(record, { orgId: "org_acme" })).toBe(true);
    expect(memoryRecordVisibleToScopeIdentity(record, { orgId: "org_globex" })).toBe(false);
    // Identity with no orgId fails closed for an org-scoped record.
    expect(memoryRecordVisibleToScopeIdentity(record, {})).toBe(false);
  });

  it("filterMemoryRecordsForScopeIdentity drops other tenants from a raw list() result", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "user", ownerId: "alice", content: "alice note" }),
      makeRecord({ scope: "user", ownerId: "bob", content: "bob note" }),
      makeRecord({ scope: "global", content: "shared note" })
    ];
    const visible = filterMemoryRecordsForScopeIdentity(records, { ownerId: "alice" });
    const contents = visible.map((record) => record.content).sort();
    expect(contents).toEqual(["alice note", "shared note"]);
    expect(contents).not.toContain("bob note");
  });
});

describe("memory conflict write-gate policy", () => {
  // A `contradicts` link between two records is the modeled "contradicting write".
  function contradictionGraph(): {
    records: MemoryRecord[];
    links: MemoryLink[];
  } {
    const a = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 30 seconds" });
    const b = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 5 seconds" });
    const link = createMemoryLink({ sourceId: a.id, targetId: b.id, kind: "contradicts" });
    return { records: [a, b], links: [link] };
  }

  it("REJECTS a contradicting write: strict policy blocks an unreviewed contradiction", () => {
    const { records, links } = contradictionGraph();
    const review = createMemoryConflictReview({ records, blocks: [], links });
    expect(review.stats.contradictions).toBe(1);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0]?.kind).toBe("contradiction");
    expect(review.conflicts[0]?.severity).toBe("error");

    const policy = createMemoryConflictPolicyReview(review, { mode: "strict" });
    expect(policy.status).toBe("blocked");
    // A failed gate escalates risk to critical (risk "high" is the review-mode,
    // non-failed contradiction path — see the review-mode test below).
    expect(policy.risk).toBe("critical");
    const contradictionGate = policy.gates.find((gate) => gate.name === "contradiction_budget");
    expect(contradictionGate?.status).toBe("failed");
  });

  it("review mode marks an unreviewed contradiction as review_required with risk high (not silently passed)", () => {
    const { records, links } = contradictionGraph();
    const review = createMemoryConflictReview({ records, blocks: [], links });
    const policy = createMemoryConflictPolicyReview(review, { mode: "review" });
    // Review mode does not hard-block but must NOT pass — it gates on human review.
    expect(policy.status).toBe("review_required");
    // No gate failed here, but an open contradiction still lifts risk to high.
    expect(policy.risk).toBe("high");
    const contradictionGate = policy.gates.find((gate) => gate.name === "contradiction_budget");
    expect(contradictionGate?.status).toBe("pending");
  });

  it("ADMITS a clean write: a graph with no conflict links passes the policy", () => {
    const a = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 30 seconds" });
    const b = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the cache ttl is 60 seconds" });
    // "supports" is not a conflict kind, so it produces no conflicts.
    const link = createMemoryLink({ sourceId: a.id, targetId: b.id, kind: "supports" });
    const review = createMemoryConflictReview({ records: [a, b], blocks: [], links: [link] });
    expect(review.stats.total).toBe(0);
    expect(review.conflicts).toHaveLength(0);

    const policy = createMemoryConflictPolicyReview(review, { mode: "strict" });
    expect(policy.status).toBe("passed");
    expect(policy.risk).toBe("low");
    expect(policy.gates.every((gate) => gate.status === "passed")).toBe(true);
  });

  it("a resolved conflict link is excluded from the review by default", () => {
    const a = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 30 seconds" });
    const b = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 5 seconds" });
    const resolvedLink = createMemoryLink({
      sourceId: a.id,
      targetId: b.id,
      kind: "contradicts",
      metadata: { resolvedAt: "2026-06-10T00:00:00.000Z" }
    });
    const review = createMemoryConflictReview({ records: [a, b], blocks: [], links: [resolvedLink] });
    expect(review.stats.total).toBe(0);
    expect(review.stats.resolvedLinks).toBe(1);
    // The resolved contradiction does not block promotion.
    const policy = createMemoryConflictPolicyReview(review, { mode: "strict" });
    expect(policy.status).toBe("passed");
  });

  it("a conflict link to a missing endpoint is critical and blocks in any mode", () => {
    const a = makeRecord({ scope: "workspace", workspaceId: "ws_1", content: "the api timeout is 30 seconds" });
    // Target id points at a record that does not exist in the graph.
    const danglingLink = createMemoryLink({ sourceId: a.id, targetId: "mem_does_not_exist", kind: "contradicts" });
    const review = createMemoryConflictReview({ records: [a], blocks: [], links: [danglingLink] });
    expect(review.stats.missingEndpoints).toBe(1);

    const policy = createMemoryConflictPolicyReview(review, { mode: "review" });
    expect(policy.risk).toBe("critical");
    const missingGate = policy.gates.find((gate) => gate.name === "no_missing_endpoints");
    expect(missingGate?.status).toBe("failed");
    expect(policy.status).toBe("blocked");
  });
});

describe("memory retraction and audit", () => {
  it("excludes a retracted (deleted) record from both recall and list", async () => {
    const store = new InMemoryMemoryStore();
    const kept = await store.put({
      scope: "global",
      content: "keep this fact about widgets",
      tags: ["widgets"],
      importance: 0.5
    });
    const retracted = await store.put({
      scope: "global",
      content: "retract this stale fact about widgets",
      tags: ["widgets"],
      importance: 0.5
    });

    // Before retraction both are recallable.
    const before = await store.search({ text: "widgets", scopes: ["global"] });
    expect(before.map((result) => result.record.id).sort()).toEqual([kept.id, retracted.id].sort());

    const deleted = await store.delete(retracted.id, { actor: { userId: "auditor" } });
    expect(deleted).toBe(true);

    const afterSearch = await store.search({ text: "widgets", scopes: ["global"] });
    expect(afterSearch.map((result) => result.record.id)).toEqual([kept.id]);

    const afterList = await store.list("global");
    expect(afterList.map((record) => record.id)).toEqual([kept.id]);
  });

  it("records WHO/WHAT/WHEN in the audit log for a retraction", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({
      scope: "user",
      ownerId: "alice",
      content: "alice's old address",
      tags: ["pii"],
      importance: 0.9
    });
    const actor: MemoryOperationActor = { userId: "compliance_officer", agentId: "retention_bot" };
    await store.delete(record.id, { actor });

    const deletions = await store.listOperations({ kind: "record.delete" });
    expect(deletions).toHaveLength(1);
    const op = deletions[0];
    expect(op).toBeDefined();
    // WHO: actor recorded on both axes.
    expect(op?.actorUserId).toBe("compliance_officer");
    expect(op?.actorAgentId).toBe("retention_bot");
    // WHAT: the deleted record's id + a before-snapshot of its content.
    expect(op?.memoryId).toBe(record.id);
    expect(op?.before?.content).toBe("alice's old address");
    expect(op?.before?.scope).toBe("user");
    // After a delete there is no surviving state.
    expect(op?.after).toBeUndefined();
    // WHEN: a parseable ISO timestamp.
    expect(typeof op?.createdAt).toBe("string");
    expect(Number.isNaN(Date.parse(op?.createdAt ?? ""))).toBe(false);
  });

  it("deleting a non-existent record returns false and writes NO audit entry", async () => {
    const store = new InMemoryMemoryStore();
    const deleted = await store.delete("mem_ghost", { actor: { userId: "auditor" } });
    expect(deleted).toBe(false);
    const ops = await store.listOperations({ kind: "record.delete" });
    expect(ops).toHaveLength(0);
  });

  it("the audit log can be filtered by actor — one actor's retractions are isolated", async () => {
    const store = new InMemoryMemoryStore();
    const r1 = await store.put({ scope: "global", content: "fact one", tags: [], importance: 0.5 });
    const r2 = await store.put({ scope: "global", content: "fact two", tags: [], importance: 0.5 });
    await store.delete(r1.id, { actor: { userId: "alice" } });
    await store.delete(r2.id, { actor: { userId: "bob" } });

    const aliceOps = await store.listOperations({ actorUserId: "alice", kind: "record.delete" });
    expect(aliceOps).toHaveLength(1);
    expect(aliceOps[0]?.memoryId).toBe(r1.id);
    expect(aliceOps.every((op) => op.actorUserId === "alice")).toBe(true);
  });
});

describe("memory recall ranking", () => {
  it("uses literal retrieval for opaque identifiers instead of admitting shared prefix tokens", () => {
    const knownKey = "release-token-a1b2c3d4e5";
    const records = [
      makeRecord({ scope: "global", content: `Continuity key ${knownKey} maps to the saved release nonce.` }),
      makeRecord({ scope: "global", content: "Release token rotation guidance for operators." }),
      makeRecord({ scope: "global", content: "Release token ownership and expiry policy." })
    ];

    const knownPlan = planMemoryRecallSearch(knownKey);
    expect(knownPlan.retrieval?.mode).toBe("exact");
    expect(searchMemoryRecords(records, { ...knownPlan, scopes: ["global"] })).toHaveLength(1);

    const missingPlan = planMemoryRecallSearch('"release-token-f9e8d7c6b5" exact');
    expect(missingPlan).toEqual({ text: "release-token-f9e8d7c6b5", retrieval: { mode: "exact" } });
    expect(searchMemoryRecords(records, { ...missingPlan, scopes: ["global"] })).toHaveLength(0);

    expect(planMemoryRecallSearch("preferred editor")).toEqual({ text: "preferred editor" });
  });

  it("uses literal retrieval for opaque identifiers during automatic context assembly", async () => {
    const memory = new InMemoryMemoryStore();
    const knownKey = "release-token-a1b2c3d4e5";
    await memory.put({
      scope: "workspace",
      workspaceId: "workspace-release",
      agentId: "agent-release",
      content: `Continuity key ${knownKey} maps to nonce private-nonce-1234567890.`,
      tags: ["continuity"],
      importance: 0.9
    });
    const agent: AgentSpec = {
      id: "agent-release",
      name: "Release Agent",
      instructions: "Answer from governed context.",
      model: "echo",
      memory: { enabled: true, scopes: ["workspace"], topK: 8 }
    };
    const pack = await assembleContextPack({
      memory,
      agent,
      input: { input: "release-token-f9e8d7c6b5", workspaceId: "workspace-release" },
      context: {
        runId: "run-release",
        traceId: "trace-release",
        agent,
        sessionId: "session-release",
        workspaceId: "workspace-release"
      }
    });

    expect(pack.entries).toHaveLength(0);
  });

  it("ranks the more relevant record first (real ordering, not insertion order)", () => {
    // The weak record is inserted FIRST so insertion order would put it on top;
    // a real ranker must reorder by keyword overlap.
    const weak = makeRecord({ scope: "global", content: "the database connection pool size", tags: ["db"] });
    const strong = makeRecord({
      scope: "global",
      content: "redis cache eviction policy and redis cache ttl tuning",
      tags: ["redis", "cache"]
    });
    const results = searchMemoryRecords([weak, strong], {
      text: "redis cache",
      scopes: ["global"]
    } satisfies MemoryQuery);
    expect(results).toHaveLength(1);
    expect(results[0]?.record.id).toBe(strong.id);
    expect(results[0]?.score).toBeGreaterThan(0);
  });

  it("breaks ties toward the more important record", () => {
    const low = makeRecord({ scope: "global", content: "alpha signal beacon", tags: [], importance: 0.1 });
    const high = makeRecord({ scope: "global", content: "alpha signal beacon", tags: [], importance: 5 });
    const results = searchMemoryRecords([low, high], {
      text: "alpha signal beacon",
      scopes: ["global"]
    } satisfies MemoryQuery);
    expect(results).toHaveLength(2);
    // Same lexical overlap; the higher-importance record must outrank the lower one.
    expect(results[0]?.record.id).toBe(high.id);
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? Number.POSITIVE_INFINITY);
  });

  it("excludes an expired record from recall (TTL fail-closed)", () => {
    const live = makeRecord({ scope: "global", content: "live fact about quasars", tags: ["astro"] });
    const expired = makeRecord({
      scope: "global",
      content: "expired fact about quasars",
      tags: ["astro"],
      metadata: { expiresAt: "2000-01-01T00:00:00.000Z" }
    });
    const results = searchMemoryRecords([live, expired], {
      text: "quasars",
      scopes: ["global"]
    } satisfies MemoryQuery);
    expect(results.map((result) => result.record.id)).toEqual([live.id]);
  });

  it("drops records below minScore and respects the limit", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "global", content: "matching token apple", tags: [] }),
      makeRecord({ scope: "global", content: "matching token apple banana", tags: [] }),
      makeRecord({ scope: "global", content: "completely unrelated content", tags: [] })
    ];
    const limited = searchMemoryRecords(records, {
      text: "apple",
      scopes: ["global"],
      limit: 1
    } satisfies MemoryQuery);
    // Two records match "apple"; the limit caps results to 1.
    expect(limited).toHaveLength(1);
    expect(limited[0]?.record.content).toContain("apple");

    // A minScore above any achievable score yields nothing (negative).
    const gated = searchMemoryRecords(records, {
      text: "apple",
      scopes: ["global"],
      retrieval: { minScore: 1_000_000 }
    } satisfies MemoryQuery);
    expect(gated).toHaveLength(0);
  });

  it("returns an empty result for a query whose scope no record belongs to", () => {
    const records: MemoryRecord[] = [
      makeRecord({ scope: "global", content: "global only fact", tags: [] })
    ];
    const results = searchMemoryRecords(records, {
      text: "global only fact",
      scopes: ["session"],
      sessionId: "sess_1"
    } satisfies MemoryQuery);
    expect(results).toHaveLength(0);
  });
});
