import { describe, expect, it } from "vitest";
import {
  SwarmApprovalError,
  SwarmApprovalInbox,
  createLockedPermissionProfile,
  isLockedPermissionProfile,
  type SwarmApprovalActor,
} from "./swarm-inbox.js";

const human: SwarmApprovalActor = { id: "operator-1", kind: "human", provenance: "hub" };
const worker = (id: string) => ({ id, kind: "worker" as const, provenance: "remote-worker" });

describe("swarm approval inbox", () => {
  it("serves an indexed page from a high volume pending set", () => {
    const inbox = new SwarmApprovalInbox({ defaultTtlMs: 60 * 60 * 1000 });
    for (let index = 0; index < 100_000; index += 1) {
      inbox.add({
        id: `approval-${index}`,
        swarmId: index % 2 === 0 ? "swarm-a" : "swarm-b",
        workerId: `worker-${index}`,
        fingerprint: `fingerprint-${index % 20}`,
        groupKey: `fingerprint-${index % 20}`,
        tool: "read_file",
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
    }
    const page = inbox.page(
      { swarmId: "swarm-a", status: "pending", fingerprint: "fingerprint-4" },
      200,
    );
    expect(page.approvals).toHaveLength(200);
    expect(page.total).toBe(5_000);
    expect(
      page.approvals.every(
        (record) =>
          record.swarmId === "swarm-a" &&
          record.status === "pending" &&
          record.fingerprint === "fingerprint-4",
      ),
    ).toBe(true);
    inbox.close();
  }, 20_000);

  it("groups identical fingerprints within a swarm across roles and keeps swarms separate", () => {
    const inbox = new SwarmApprovalInbox({ defaultTtlMs: 10_000 });
    inbox.add({
      id: "a-1",
      swarmId: "swarm-a",
      workerId: "w-1",
      role: "researcher",
      fingerprint: "same",
      tool: "search",
    });
    inbox.add({
      id: "a-2",
      swarmId: "swarm-a",
      workerId: "w-2",
      role: "reviewer",
      fingerprint: "same",
      tool: "search",
    });
    inbox.add({
      id: "b-1",
      swarmId: "swarm-b",
      workerId: "w-3",
      role: "reviewer",
      fingerprint: "same",
      tool: "search",
    });
    const groups = inbox.groups({ swarmId: "swarm-a", fingerprint: "same" });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      count: 2,
      pending: 2,
      approvalIds: ["a-1", "a-2"],
      roles: ["researcher", "reviewer"],
    });
    expect(inbox.groups({ swarmId: "swarm-b", fingerprint: "same" })[0]?.approvalIds).toEqual([
      "b-1",
    ]);
  });

  it("requires a human hub actor and rejects remote provenance spoofing", () => {
    const inbox = new SwarmApprovalInbox({ defaultTtlMs: 10_000 });
    inbox.add({ id: "human-gate", swarmId: "swarm-a", workerId: "w-1", fingerprint: "f" });
    expect(() => inbox.decide("human-gate", "approve", worker("w-1"))).toThrowError(
      SwarmApprovalError,
    );
    try {
      inbox.decide("human-gate", "approve", worker("w-1"));
    } catch (error) {
      expect(error).toMatchObject({ status: 403, code: "HUMAN_ONLY_DECISION" });
    }
    expect(() =>
      inbox.decide("human-gate", "approve", { id: "spoof", kind: "human", provenance: "worker" }),
    ).toThrowError(/human/i);
    expect(inbox.decide("human-gate", "approve", human).status).toBe("approved");
  });

  it("fails closed to denied when the pending TTL elapses", () => {
    let now = 1_000;
    const inbox = new SwarmApprovalInbox({ clock: () => now, defaultTtlMs: 50 });
    inbox.add({ id: "expires", swarmId: "swarm-a", workerId: "w-1", fingerprint: "f" });
    expect(inbox.get("expires")?.status).toBe("pending");
    now = 1_051;
    expect(inbox.get("expires")).toMatchObject({
      status: "denied",
      resolution: { decision: "deny", reason: "expired" },
    });
    expect(() => inbox.decide("expires", "approve", human)).toThrowError(/already been decided/i);
    expect(
      inbox
        .audit({ approvalId: "expires" })
        .some((entry) => entry.kind === "expired" && entry.decision === "deny"),
    ).toBe(true);
  });

  it("batch decides a group with an audit entry for every request", () => {
    const inbox = new SwarmApprovalInbox({ defaultTtlMs: 10_000 });
    inbox.add({
      id: "batch-1",
      swarmId: "swarm-a",
      workerId: "w-1",
      fingerprint: "batch",
      role: "one",
    });
    inbox.add({
      id: "batch-2",
      swarmId: "swarm-a",
      workerId: "w-2",
      fingerprint: "batch",
      role: "two",
    });
    const result = inbox.decideGroup("batch", "deny", human, {
      swarmId: "swarm-a",
      reason: "review declined",
    });
    expect(result.approvalIds).toEqual(["batch-1", "batch-2"]);
    expect(
      result.records.every(
        (record) => record.status === "denied" && record.resolution?.reason === "review declined",
      ),
    ).toBe(true);
    expect(
      inbox
        .audit({ swarmId: "swarm-a" })
        .filter((entry) => entry.kind === "decided")
        .at(-1)?.approvalIds,
    ).toEqual(["batch-1", "batch-2"]);
  });

  it("promotes a swarm scoped expiring rule with an HMAC chain", () => {
    let now = 10_000;
    const inbox = new SwarmApprovalInbox({
      clock: () => now,
      hmacKey: "test-key",
      defaultTtlMs: 10_000,
    });
    inbox.add({
      id: "rule-1",
      swarmId: "swarm-a",
      workerId: "w-1",
      fingerprint: "same",
      groupKey: "same",
      tool: "search",
    });
    const first = inbox.decide("rule-1", "approve", human, { promoteRule: true, ruleTtlMs: 100 });
    expect(first.rule).toMatchObject({
      swarmId: "swarm-a",
      fingerprint: "same",
      decision: "approve",
      previousMac: "genesis",
    });
    expect(inbox.verifyRuleChain("swarm-a")).toBe(true);
    const second = inbox.add({
      id: "rule-2",
      swarmId: "swarm-a",
      workerId: "w-2",
      fingerprint: "same",
      groupKey: "same",
      tool: "search",
    });
    expect(second.status).toBe("approved");
    now = 10_101;
    expect(
      inbox.add({
        id: "rule-3",
        swarmId: "swarm-a",
        workerId: "w-3",
        fingerprint: "same",
        groupKey: "same",
        tool: "search",
      }).status,
    ).toBe("pending");
  });

  it("keeps remote workers on an immutable managed profile", () => {
    const profile = createLockedPermissionProfile("swarm-a", { allowedTools: ["search"] });
    expect(isLockedPermissionProfile(profile)).toBe(true);
    const inbox = new SwarmApprovalInbox({ defaultTtlMs: 10_000 });
    const accepted = inbox.add({
      id: "profile-ok",
      swarmId: "swarm-a",
      workerId: "w-1",
      actor: worker("w-1"),
      permissionProfile: profile,
      tool: "search",
    });
    expect(accepted.permissionProfile).toMatchObject({
      locked: true,
      managed: true,
      swarmId: "swarm-a",
    });
    expect(() =>
      inbox.add({
        id: "profile-bypass",
        swarmId: "swarm-a",
        workerId: "w-1",
        actor: worker("w-1"),
        permissionProfile: { ...profile, locked: false },
        tool: "search",
      }),
    ).toThrowError(SwarmApprovalError);
    expect(() =>
      inbox.add({
        id: "profile-turbo",
        swarmId: "swarm-a",
        workerId: "w-1",
        actor: worker("w-1"),
        permissionProfile: profile,
        tool: "Turbo",
      }),
    ).toThrowError(/privilege|Turbo/i);
    expect(() =>
      inbox.add({
        id: "profile-unlisted",
        swarmId: "swarm-a",
        workerId: "w-1",
        actor: worker("w-1"),
        permissionProfile: profile,
        tool: "write_file",
      }),
    ).toThrowError(/allowed/i);
  });
});
