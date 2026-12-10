import { describe, expect, it } from "vitest";
import {
  createContextLease,
  createMemoryBlock,
  evaluateSharedMemoryLease,
  sharedMemoryLeaseReviewToJson
} from "./index.js";

describe("shared-memory lease safety", () => {
  it("passes an active lease for an attached holder with read permission", () => {
    const block = createMemoryBlock({
      label: "Release review runbook",
      content: "Use the launch evidence packet before approving the release.",
      scope: "workspace",
      workspaceId: "workspace_release",
      agentIds: ["reviewer"],
      readOnly: true
    });
    const lease = createContextLease({
      id: "lease_shared_memory_ok",
      issuer: { id: "agent:planner", kind: "agent", agentId: "planner" },
      holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["read", "cite"],
      scope: "workspace:release",
      expiresAt: "2100-01-01T00:00:00.000Z",
      createdAt: "2026-05-30T00:00:00.000Z"
    });

    const review = evaluateSharedMemoryLease({
      lease,
      blocks: [block],
      actorAgentId: "reviewer",
      operation: "read",
      policy: {
        allowedScopes: ["workspace"],
        requireBlockAttachment: true
      },
      now: "2026-05-30T00:00:00.000Z"
    });

    expect(review.passed).toBe(true);
    expect(review.status).toBe("passed");
    expect(review.refs).toEqual([
      expect.objectContaining({
        id: block.id,
        kind: "block",
        attachedToHolder: true,
        readOnly: true,
        issues: []
      })
    ]);
    expect(sharedMemoryLeaseReviewToJson(review)).toMatchObject({
      leaseId: "lease_shared_memory_ok",
      holderAgentId: "reviewer",
      actorAgentId: "reviewer",
      operation: "read",
      passed: true,
      status: "passed"
    });
  });

  it("fails unsafe write-back, holder mismatch, and unknown memory refs", () => {
    const block = createMemoryBlock({
      label: "Billing shared notes",
      content: "Billing launch notes are still under review.",
      scope: "workspace",
      workspaceId: "workspace_release",
      agentIds: ["billing-specialist"],
      readOnly: true
    });
    const lease = createContextLease({
      id: "lease_shared_memory_unsafe",
      issuer: { id: "agent:planner", kind: "agent", agentId: "planner" },
      holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      refs: [
        { kind: "memory", id: block.id },
        { kind: "memory", id: "memblock_missing" }
      ],
      permissions: ["read"],
      scope: "workspace:release",
      expiresAt: "2100-01-01T00:00:00.000Z",
      createdAt: "2026-05-30T00:00:00.000Z"
    });

    const review = evaluateSharedMemoryLease({
      lease,
      blocks: [block],
      actorAgentId: "analyst",
      operation: "write_back",
      policy: {
        allowedScopes: ["workspace"],
        requireKnownRefs: true,
        requireBlockAttachment: true,
        blockWritesRequireWritable: true
      },
      now: "2026-05-30T00:00:00.000Z"
    });

    expect(review.passed).toBe(false);
    expect(review.status).toBe("failed");
    expect(review.score).toBeLessThan(1);
    expect(review.issues).toEqual(
      expect.arrayContaining([
        "actor agent analyst does not match lease holder reviewer",
        "missing permission write_back",
        `block ${block.id} is not attached to agent analyst`,
        `block ${block.id} is read-only and cannot accept write_back`,
        "unknown memory ref memblock_missing"
      ])
    );
    expect(review.refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: block.id,
          kind: "block",
          attachedToHolder: false,
          readOnly: true,
          issues: expect.arrayContaining([
            `block ${block.id} is not attached to agent analyst`,
            `block ${block.id} is read-only and cannot accept write_back`
          ])
        }),
        expect.objectContaining({
          id: "memblock_missing",
          kind: "unknown",
          issues: ["unknown memory ref memblock_missing"]
        })
      ])
    );
    expect(sharedMemoryLeaseReviewToJson(review)).toMatchObject({
      leaseId: "lease_shared_memory_unsafe",
      passed: false,
      status: "failed",
      refs: expect.arrayContaining([expect.objectContaining({ id: "memblock_missing", kind: "unknown" })])
    });
  });
});
