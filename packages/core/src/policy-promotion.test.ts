import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACTIVE_POLICY_STATUS,
  isSupersededPolicyStatus,
  planPolicyPromotion,
  previousPolicyVersion,
  selectPolicyVersionsToSupersede,
  supersedePolicyRecord,
  SUPERSEDED_POLICY_STATUS
} from "./policy-promotion.js";

interface TestPolicy {
  readonly id: string;
  readonly policyId: string;
  readonly routerId?: string;
  readonly version: number;
  readonly status: string;
  readonly updatedAt: string;
  readonly metadata?: Record<string, unknown>;
}

function policy(overrides: Partial<TestPolicy> & { id: string; version: number }): TestPolicy {
  return {
    policyId: "p",
    status: DEFAULT_ACTIVE_POLICY_STATUS,
    updatedAt: `2026-09-01T00:00:0${overrides.version}.000Z`,
    ...overrides
  };
}

describe("policy promotion invariant", () => {
  it("selects the previously promoted version of the same policy", () => {
    const v1 = policy({ id: "v1", version: 1 });
    const v2 = policy({ id: "v2", version: 2 });
    expect(selectPolicyVersionsToSupersede({ record: v2, existing: [v1, v2] }).map((r) => r.id)).toEqual(["v1"]);
  });

  it("leaves other policy ids alone", () => {
    const mine = policy({ id: "v1", version: 1 });
    const theirs = policy({ id: "other", version: 1, policyId: "different" });
    expect(selectPolicyVersionsToSupersede({ record: policy({ id: "v2", version: 2 }), existing: [mine, theirs] })
      .map((r) => r.id)).toEqual(["v1"]);
  });

  it("honours a custom scope so one policy id may be promoted per router", () => {
    const routerA = policy({ id: "a1", version: 1, routerId: "a" });
    const routerB = policy({ id: "b1", version: 1, routerId: "b" });
    const incoming = policy({ id: "a2", version: 2, routerId: "a" });
    const superseded = selectPolicyVersionsToSupersede({
      record: incoming,
      existing: [routerA, routerB],
      sameScope: (candidate, record) => candidate.policyId === record.policyId && candidate.routerId === record.routerId
    });
    expect(superseded.map((r) => r.id)).toEqual(["a1"]);
  });

  it("supersedes nothing when the incoming record is not being promoted", () => {
    const v1 = policy({ id: "v1", version: 1 });
    const candidate = policy({ id: "v2", version: 2, status: "candidate" });
    expect(selectPolicyVersionsToSupersede({ record: candidate, existing: [v1] })).toEqual([]);
  });

  it("supersedes nothing for a duplicate write, so repeating a promotion is idempotent", () => {
    const v1 = policy({ id: "v1", version: 1 });
    const other = policy({ id: "v0", version: 0 });
    expect(selectPolicyVersionsToSupersede({ record: v1, existing: [other, v1], created: false })).toEqual([]);
  });

  it("does not supersede the record being written", () => {
    const v1 = policy({ id: "v1", version: 1 });
    expect(selectPolicyVersionsToSupersede({ record: v1, existing: [v1] })).toEqual([]);
  });

  it("stamps the superseded record with the replacement id and the SAME instant", () => {
    const v1 = policy({ id: "v1", version: 1 });
    const v2 = policy({ id: "v2", version: 2, updatedAt: "2026-09-02T00:00:00.000Z" });
    const plan = planPolicyPromotion({ record: v2, existing: [v1, v2] });
    expect(plan.record).toBe(v2);
    expect(plan.superseded).toHaveLength(1);
    expect(plan.superseded[0]!.status).toBe(SUPERSEDED_POLICY_STATUS);
    // Same timestamp: a later one would sort the old row as newest and mint a duplicate version.
    expect(plan.superseded[0]!.updatedAt).toBe(v2.updatedAt);
    expect(plan.superseded[0]!.metadata).toMatchObject({ supersededBy: "v2", supersededAt: v2.updatedAt });
  });

  it("keeps every other field of the superseded record", () => {
    const v1 = { ...policy({ id: "v1", version: 1 }), metadata: { reviewer: "qa" } };
    const superseded = supersedePolicyRecord(v1, { supersededBy: "v2", at: "2026-09-02T00:00:00.000Z" });
    expect(superseded.version).toBe(1);
    expect(superseded.policyId).toBe("p");
    expect(superseded.metadata).toMatchObject({ reviewer: "qa", supersededBy: "v2" });
  });

  it("supersedes every stale promoted version, not just the newest", () => {
    const stale = [policy({ id: "v1", version: 1 }), policy({ id: "v2", version: 2 })];
    const plan = planPolicyPromotion({ record: policy({ id: "v3", version: 3 }), existing: stale });
    expect(plan.superseded.map((r) => r.id).sort()).toEqual(["v1", "v2"]);
  });

  it("picks the predecessor by highest version, not by most recently touched", () => {
    const v1 = { ...policy({ id: "v1", version: 1 }), updatedAt: "2026-09-09T00:00:00.000Z" };
    const v2 = { ...policy({ id: "v2", version: 2 }), updatedAt: "2026-09-01T00:00:00.000Z" };
    expect(previousPolicyVersion([v1, v2], { policyId: "p" })?.id).toBe("v2");
  });

  it("reports the superseded status", () => {
    expect(isSupersededPolicyStatus(SUPERSEDED_POLICY_STATUS)).toBe(true);
    expect(isSupersededPolicyStatus("promoted")).toBe(false);
  });
});
