import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SqliteOmegaDelegatedWorkArtifactStore,
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createDelegatedWorkSession,
  createOmegaCodeReviewReceipt,
  createOmegaWorktreeLease
} from "./index.js";

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-delegated-work-"));
  return path.join(dir, "delegated-work.db");
}

function delegatedWorkArtifacts() {
  const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" });
  const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
  const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
  const plan = createAgentOrchestrationPlan({
    planId: "sqlite-delegated-work-plan",
    objective: "Persist delegated-work evidence in SQLite.",
    createdAt: "2026-06-05T01:00:00.000Z",
    initiator: integrator,
    participants: [
      { endpoint: integrator, role: "integrator", required: true },
      { endpoint: worker, role: "owner", required: true },
      { endpoint: reviewer, role: "reviewer", required: true }
    ],
    workItems: [{
      id: "sqlite-worker-ledger",
      title: "SQLite worker ledger",
      objective: "Persist delegated worker evidence records.",
      ownerId: "agent:worker",
      reviewerId: "agent:reviewer",
      contextRefs: ["context:sqlite-delegated-work"],
      expectedEvidence: ["proof:sqlite-delegated-work"]
    }]
  });
  const lease = createOmegaWorktreeLease({
    leaseId: "lease-sqlite-delegated-work",
    createdAt: "2026-06-05T01:01:00.000Z",
    owner: worker,
    reviewer,
    mergeOwner: integrator,
    paths: ["packages/core/src/sqlite.ts"],
    rollbackRef: "rollback:sqlite-delegated-work"
  });
  const session = createDelegatedWorkSession({
    sessionId: "session-sqlite-delegated-work",
    createdAt: "2026-06-05T01:02:00.000Z",
    updatedAt: "2026-06-05T01:04:00.000Z",
    status: "succeeded",
    plan,
    workItemId: "sqlite-worker-ledger",
    worktreeLeases: [lease],
    artifactRefs: ["artifact:sqlite-delegated-work"],
    proofReceiptRefs: ["proof:sqlite-delegated-work"],
    evidenceRefs: ["proof:sqlite-delegated-work"]
  });
  const review = createOmegaCodeReviewReceipt({
    receiptId: "review-sqlite-delegated-work",
    reviewedAt: "2026-06-05T01:05:00.000Z",
    session,
    reviewer,
    commands: [{ cmd: "pnpm --filter @omega/core exec vitest run src/sqlite-delegated-work-store.test.ts", exitCode: 0 }]
  });
  const conflictingLease = createOmegaWorktreeLease({
    leaseId: "lease-sqlite-delegated-work",
    createdAt: "2026-06-05T01:01:00.000Z",
    owner: worker,
    reviewer,
    mergeOwner: integrator,
    paths: ["packages/core/src/other.ts"],
    rollbackRef: "rollback:sqlite-delegated-work"
  });
  return { lease, session, review, conflictingLease };
}

describe("SqliteOmegaDelegatedWorkArtifactStore", () => {
  const opened: SqliteOmegaDelegatedWorkArtifactStore[] = [];
  const track = (store: SqliteOmegaDelegatedWorkArtifactStore) => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("saves, gets, filters, and deduplicates delegated-work artifact records", async () => {
    const artifacts = delegatedWorkArtifacts();
    const store = track(await SqliteOmegaDelegatedWorkArtifactStore.open(await tempDbPath()));

    const lease = await store.save({
      id: "lease-record",
      artifact: artifacts.lease,
      source: "unit",
      tags: ["lease"],
      createdAt: "2026-06-05T01:01:10.000Z"
    });
    const session = await store.save({
      id: "session-record",
      artifact: artifacts.session,
      source: "unit",
      tags: ["session"],
      createdAt: "2026-06-05T01:02:10.000Z"
    });
    const review = await store.save({
      id: "review-record",
      artifact: artifacts.review,
      source: "unit",
      tags: ["review"],
      createdAt: "2026-06-05T01:05:10.000Z"
    });

    await expect(store.get("session-record")).resolves.toMatchObject({
      id: "session-record",
      kind: "delegated_work_session",
      status: "succeeded",
      planId: "sqlite-delegated-work-plan",
      workItemId: "sqlite-worker-ledger",
      sessionId: "session-sqlite-delegated-work"
    });
    await expect(store.save({
      id: "session-record",
      artifact: artifacts.session,
      source: "unit",
      tags: ["session"],
      createdAt: "2026-06-05T01:02:10.000Z"
    })).resolves.toEqual(session);
    await expect(store.save({
      id: "lease-record",
      artifact: artifacts.conflictingLease
    })).rejects.toThrow("identity conflict");

    expect((await store.list()).map((item) => item.id)).toEqual(["lease-record", "session-record", "review-record"]);
    expect((await store.list({ kind: "worktree_lease" })).map((item) => item.id)).toEqual([lease.id]);
    expect((await store.list({ source: "unit", tags: ["delegated-work", "session"] })).map((item) => item.id)).toEqual([session.id]);
    expect((await store.list({ planId: "sqlite-delegated-work-plan" })).map((item) => item.id)).toEqual([session.id, review.id]);
    expect((await store.list({ workItemId: "sqlite-worker-ledger" })).map((item) => item.id)).toEqual([session.id, review.id]);
    expect((await store.list({ sessionId: "session-sqlite-delegated-work", limit: 1 })).map((item) => item.id)).toEqual([review.id]);
  });

  it("survives a simulated restart on the same database file", async () => {
    const dbPath = await tempDbPath();
    const artifacts = delegatedWorkArtifacts();
    const writer = track(await SqliteOmegaDelegatedWorkArtifactStore.open(dbPath));
    await writer.save({
      id: "session-record",
      artifact: artifacts.session,
      source: "unit",
      tags: ["session"],
      createdAt: "2026-06-05T01:02:10.000Z"
    });
    writer.close();
    opened.pop();

    const reader = track(await SqliteOmegaDelegatedWorkArtifactStore.open(dbPath));
    await expect(reader.get("session-record")).resolves.toMatchObject({
      id: "session-record",
      kind: "delegated_work_session",
      status: "succeeded"
    });
    await expect(reader.list({ tag: "session" })).resolves.toHaveLength(1);
  });
});
