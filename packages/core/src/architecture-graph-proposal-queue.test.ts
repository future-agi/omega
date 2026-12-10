import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileArchitectureGraphProposalQueueStore,
  InMemoryArchitectureGraphProposalQueueStore,
  createArchitectureGraphProposalQueueRecord,
  filterArchitectureGraphProposalQueueRecords,
  summarizeArchitectureGraphProposalQueueRecord
} from "./index.js";

const proposal = {
  protocol: "omega-architecture-graph-edit/v0",
  proposalId: "architecture-graph-edit-tool-search",
  generatedAt: "2026-05-30T16:30:00.000Z",
  agentId: "support-operator",
  blueprintId: "blueprint-support",
  sourceOrderId: "architecture-change-order-alpha",
  action: "add",
  targetKind: "tool",
  targetId: "tool_search_docs",
  label: "search_docs",
  summary: "Add tool search_docs",
  before: { tools: [] },
  after: { tools: ["search_docs"] },
  rollback: {
    action: "remove",
    summary: "Revert Add tool search_docs",
    before: { tools: ["search_docs"] },
    after: { tools: [] }
  },
  baseFingerprint: "base-fingerprint",
  afterFingerprint: "after-fingerprint",
  fingerprint: "proposal-fingerprint"
};

const review = {
  protocol: "omega-architecture-graph-edit-review/v0",
  reviewId: "architecture-graph-edit-review-tool-search",
  generatedAt: "2026-05-30T16:31:00.000Z",
  proposalId: proposal.proposalId,
  proposalFingerprint: proposal.fingerprint,
  agentId: proposal.agentId,
  blueprintId: proposal.blueprintId,
  sourceOrderId: proposal.sourceOrderId,
  targetKind: proposal.targetKind,
  targetId: proposal.targetId,
  status: "approved",
  approved: true,
  reviewer: "operator",
  summary: "Approved Add tool search_docs",
  baseFingerprint: proposal.baseFingerprint,
  observedFingerprint: proposal.baseFingerprint,
  blockers: [],
  fingerprint: "review-fingerprint"
};

const receipt = {
  protocol: "omega-architecture-graph-edit-apply/v0",
  receiptId: "architecture-graph-edit-apply-tool-search",
  generatedAt: "2026-05-30T16:32:00.000Z",
  proposalId: proposal.proposalId,
  proposalFingerprint: proposal.fingerprint,
  reviewId: review.reviewId,
  reviewStatus: review.status,
  agentId: proposal.agentId,
  blueprintId: proposal.blueprintId,
  sourceOrderId: proposal.sourceOrderId,
  action: proposal.action,
  targetKind: proposal.targetKind,
  targetId: proposal.targetId,
  label: proposal.label,
  status: "applied",
  summary: proposal.summary,
  rollback: proposal.rollback,
  blockers: [],
  baseFingerprint: proposal.baseFingerprint,
  observedFingerprint: proposal.baseFingerprint,
  afterFingerprint: proposal.afterFingerprint,
  fingerprint: "apply-fingerprint"
};

describe("Architecture graph proposal queue store", () => {
  it("creates queryable proposal queue records", () => {
    const record = createArchitectureGraphProposalQueueRecord({
      proposal,
      source: "builder",
      tags: ["review-board"],
      createdAt: "2026-05-30T16:30:30.000Z"
    });

    expect(record).toMatchObject({
      protocol: "omega-architecture-graph-proposal-queue/v0",
      id: proposal.proposalId,
      proposalId: proposal.proposalId,
      proposalFingerprint: proposal.fingerprint,
      status: "pending",
      agentId: "support-operator",
      targetKind: "tool",
      targetId: "tool_search_docs",
      source: "builder"
    });
    expect(record.tags).toEqual(expect.arrayContaining([
      "architecture-graph-proposal",
      "omega-architecture-graph-edit/v0",
      proposal.proposalId,
      "review-board"
    ]));
    expect(record.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(summarizeArchitectureGraphProposalQueueRecord(record)).toMatchObject({
      proposalId: proposal.proposalId,
      status: "pending",
      reviewCount: 0,
      receiptCount: 0
    });
  });

  it("deduplicates proposals and records review decisions", async () => {
    const store = new InMemoryArchitectureGraphProposalQueueStore();
    const queued = await store.saveProposal({ proposal, source: "builder" });
    const duplicate = await store.saveProposal({ proposal, source: "builder" });
    expect(duplicate).toEqual(queued);

    await expect(store.saveProposal({
      proposal: { ...proposal, fingerprint: "different-proposal-fingerprint" },
      source: "builder"
    })).rejects.toThrow("identity conflict");

    const reviewed = await store.reviewProposal(proposal.proposalId, {
      review,
      receipt,
      source: "builder",
      tags: ["operator-approved"],
      decidedAt: "2026-05-30T16:33:00.000Z"
    });

    expect(reviewed).toMatchObject({
      proposalId: proposal.proposalId,
      status: "applied",
      updatedAt: "2026-05-30T16:33:00.000Z"
    });
    expect(reviewed.reviews).toHaveLength(1);
    expect(reviewed.receipts).toHaveLength(1);
    expect(reviewed.tags).toEqual(expect.arrayContaining([
      "operator-approved",
      "architecture-graph-edit-review-tool-search",
      "architecture-graph-edit-apply-tool-search"
    ]));
    expect(await store.get(proposal.proposalId)).toMatchObject({ status: "applied" });
    expect(await store.list({ status: "applied", targetKind: "tool" })).toHaveLength(1);
  });

  it("persists and reloads file-backed proposal records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-graph-proposals-"));
    const storePath = path.join(tmp, "architecture-graph-proposals.json");
    try {
      const store = new FileArchitectureGraphProposalQueueStore(storePath);
      await store.saveProposal({ proposal, source: "builder", tags: ["review-board"] });
      await store.reviewProposal(proposal.proposalId, { review, decidedAt: "2026-05-30T16:31:30.000Z" });

      const reloaded = new FileArchitectureGraphProposalQueueStore(storePath);
      expect(await reloaded.get(proposal.proposalId)).toMatchObject({
        proposalId: proposal.proposalId,
        status: "approved",
        reviews: [expect.objectContaining({ reviewId: review.reviewId })]
      });
      expect(await reloaded.list({ tag: "review-board" })).toHaveLength(1);

      const payload = JSON.parse(await readFile(storePath, "utf8")) as { readonly version?: number; readonly records?: unknown[] };
      expect(payload.version).toBe(1);
      expect(payload.records).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("filters by status, target, source, and tags", () => {
    const pending = createArchitectureGraphProposalQueueRecord({ proposal, source: "builder", tags: ["local"] });
    const blocked = {
      ...pending,
      proposalId: "architecture-graph-edit-tool-search-blocked",
      id: "architecture-graph-edit-tool-search-blocked",
      status: "blocked" as const,
      targetId: "tool_blocked",
      tags: ["architecture-graph-proposal", "blocked-review"]
    };

    expect(filterArchitectureGraphProposalQueueRecords([pending, blocked], { status: "pending" }).map((item) => item.proposalId)).toEqual([
      proposal.proposalId
    ]);
    expect(filterArchitectureGraphProposalQueueRecords([pending, blocked], { targetId: "tool_blocked" }).map((item) => item.proposalId)).toEqual([
      "architecture-graph-edit-tool-search-blocked"
    ]);
    expect(filterArchitectureGraphProposalQueueRecords([pending, blocked], { source: "builder", tag: "local" })).toHaveLength(1);
  });
});
