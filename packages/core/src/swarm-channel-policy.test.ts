import { describe, expect, it } from "vitest";
import {
  SWARM_CHANNEL_PUBLIC_BOARD,
  compileSwarmChannelPolicy,
  createSwarmChannelPolicyRestriction,
  evaluateChannelMessage,
  getSwarmChannelPolicyMetrics,
  type SwarmChannelMessage,
  type SwarmChannelPlan,
} from "./swarm-channel-policy.js";

const plan: SwarmChannelPlan = {
  tenantId: "tenant-a",
  swarmId: "swarm-a",
  members: [
    { id: "worker-b", role: "worker" },
    { id: "coordinator", role: "coordinator" },
    { id: "verifier", role: "verifier" },
    { id: "worker-a", role: "worker" },
  ],
  allowedWorkerEdges: [{ fromId: "worker-a", toId: "worker-b", bidirectional: true }],
};

function message(overrides: Partial<SwarmChannelMessage> = {}): SwarmChannelMessage {
  return {
    from: "worker-a",
    to: "coordinator",
    channel: "dm",
    kind: "event",
    content: "hello",
    tenantId: "tenant-a",
    swarmId: "swarm-a",
    ...overrides,
  };
}

describe("swarm channel policy compiler", () => {
  it("compiles the same matrix regardless of input member order", () => {
    const first = compileSwarmChannelPolicy(plan);
    const second = compileSwarmChannelPolicy({ ...plan, members: [...plan.members!].reverse() });
    expect(first).toEqual(second);
    expect(first.protocol).toBe("omega-swarm-channel-policy/v0");
    expect(first.memberIds).toEqual(["coordinator", "verifier", "worker-a", "worker-b"]);
    expect(first.channels).toEqual(["board", "dm"]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.matrix)).toBe(true);
  });

  it("derives coordinator and verifier roles from member role text", () => {
    const compiled = compileSwarmChannelPolicy({
      members: [
        { id: "lead", role: "orchestrator" },
        { id: "check", role: "reviewer" },
        { id: "worker", role: "executor" },
      ],
    });
    expect(compiled.coordinatorIds).toEqual(["lead"]);
    expect(compiled.verifierIds).toEqual(["check"]);
    expect(compiled.workerIds).toEqual(["worker"]);
  });

  it("keeps worker to worker routes closed unless explicitly declared", () => {
    const compiled = compileSwarmChannelPolicy({ members: plan.members });
    expect(compiled.matrix["worker-a"]?.["worker-b"]).toEqual(["board"]);
    expect(compiled.matrix["worker-a"]?.["coordinator"]).toEqual(["board", "dm"]);
  });
});

describe("swarm channel policy evaluation", () => {
  it("allows every member to post to the public board and wraps content as untrusted", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    const decision = evaluateChannelMessage(
      compiled,
      message({ to: undefined, channel: "public", content: "status" }),
    );
    expect(decision.allowed).toBe(true);
    expect(decision.envelope).toMatchObject({
      trust: "untrusted",
      provenance: { senderId: "worker-a", channel: "board" },
      content: "status",
    });
  });

  it("allows worker to coordinator and verifier DMs in either direction", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    expect(evaluateChannelMessage(compiled, message({ to: "coordinator" })).allowed).toBe(true);
    expect(evaluateChannelMessage(compiled, message({ to: "verifier" })).allowed).toBe(true);
    expect(
      evaluateChannelMessage(compiled, message({ from: "coordinator", to: "worker-a" })).allowed,
    ).toBe(true);
    expect(
      evaluateChannelMessage(compiled, message({ from: "verifier", to: "worker-a" })).allowed,
    ).toBe(true);
  });

  it("denies an undeclared worker DM with a structured denial", () => {
    const compiled = compileSwarmChannelPolicy({ members: plan.members });
    const decision = evaluateChannelMessage(compiled, message({ to: "worker-b" }));
    expect(decision).toMatchObject({
      allowed: false,
      reason: "edge_not_allowed",
      denial: { code: "edge_not_allowed", senderId: "worker-a", recipientIds: ["worker-b"] },
    });
    expect(decision.metrics).toMatchObject({
      denied: true,
      denialCode: "edge_not_allowed",
      senderId: "worker-a",
    });
    expect(getSwarmChannelPolicyMetrics(compiled)).toMatchObject({
      denied: 1,
      denialsByReason: { edge_not_allowed: 1 },
      denialsBySender: { "worker-a": 1 },
    });
  });

  it("permits only the coordinator to broadcast to @all", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    expect(
      evaluateChannelMessage(compiled, message({ from: "worker-a", to: "@all", channel: "board" })),
    ).toMatchObject({ allowed: false, reason: "broadcast_not_allowed" });
    expect(
      evaluateChannelMessage(
        compiled,
        message({ from: "coordinator", to: "@all", channel: "board" }),
      ),
    ).toMatchObject({ allowed: true });
  });

  it("refuses approval, control and credential message kinds from every sender", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    for (const kind of ["approval", "control", "credential"] as const) {
      const decision = evaluateChannelMessage(compiled, message({ kind }));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe(
        kind === "approval" ? "worker_approval_forbidden" : "forbidden_message_kind",
      );
    }
    expect(
      evaluateChannelMessage(compiled, message({ from: "coordinator", kind: "approval" })).allowed,
    ).toBe(false);
  });

  it("denies unknown senders and recipients before any delivery is counted", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    expect(evaluateChannelMessage(compiled, message({ from: "intruder" }))).toMatchObject({
      allowed: false,
      reason: "unknown_sender",
    });
    expect(evaluateChannelMessage(compiled, message({ to: "intruder" }))).toMatchObject({
      allowed: false,
      reason: "unknown_recipient",
    });
    expect(evaluateChannelMessage(compiled, message({ channel: "dm", to: "@all" }))).toMatchObject({
      allowed: false,
      reason: "broadcast_not_allowed",
    });
  });

  it("enforces a byte payload cap", () => {
    const compiled = compileSwarmChannelPolicy(plan, { maxPayloadBytes: 8 });
    const decision = evaluateChannelMessage(compiled, message({ content: "123456789" }));
    expect(decision).toMatchObject({ allowed: false, reason: "payload_too_large" });
    expect(decision.metrics.payloadBytes).toBeGreaterThan(8);
  });

  it("enforces fanout caps and treats @all as the full roster", () => {
    const compiled = compileSwarmChannelPolicy(plan, { maxFanout: 1 });
    expect(
      evaluateChannelMessage(compiled, message({ to: ["coordinator", "verifier"] })),
    ).toMatchObject({ allowed: false, reason: "fanout_exceeded" });
    expect(
      evaluateChannelMessage(
        compiled,
        message({ from: "coordinator", to: "@all", channel: "board" }),
      ),
    ).toMatchObject({ allowed: false, reason: "fanout_exceeded" });
  });

  it("uses a per-sender sliding window and does not spend denied attempts", () => {
    const compiled = compileSwarmChannelPolicy(
      { members: plan.members },
      { maxMessagesPerWindow: 2, windowMs: 100 },
    );
    expect(evaluateChannelMessage(compiled, message(), { nowMs: 0 }).allowed).toBe(true);
    expect(evaluateChannelMessage(compiled, message(), { nowMs: 50 }).allowed).toBe(true);
    expect(evaluateChannelMessage(compiled, message(), { nowMs: 50 })).toMatchObject({
      allowed: false,
      reason: "rate_limit_exceeded",
      metrics: { senderMessagesInWindow: 2 },
    });
    expect(
      evaluateChannelMessage(compiled, message({ to: "worker-b" }), { nowMs: 50 }),
    ).toMatchObject({
      allowed: false,
      reason: "edge_not_allowed",
      metrics: { senderMessagesInWindow: 2 },
    });
    expect(evaluateChannelMessage(compiled, message(), { nowMs: 101 })).toMatchObject({
      allowed: true,
      metrics: { senderMessagesInWindow: 2 },
    });
  });

  it("redacts secret-shaped strings and keys before returning an envelope", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    const decision = evaluateChannelMessage(
      compiled,
      message({ content: { note: "token=super-secret", apiKey: "value" } }),
    );
    expect(decision.allowed).toBe(true);
    expect(JSON.stringify(decision.envelope)).not.toContain("super-secret");
    expect(JSON.stringify(decision.envelope)).not.toContain('"value"');
    expect(JSON.stringify(decision.envelope)).toContain("[REDACTED_SECRET]");
  });

  it("denies messages whose caller scope does not match the compiled scope", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    const decision = evaluateChannelMessage(compiled, message({ tenantId: "tenant-b" }));
    expect(decision).toMatchObject({ allowed: false, reason: "resource_scope_mismatch" });
  });

  it("uses the same default-deny decision through the mesh restriction callback", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    const restrict = createSwarmChannelPolicyRestriction(compiled);
    expect(restrict("worker-a", "worker-b")).toBeUndefined();
    const closed = createSwarmChannelPolicyRestriction(
      compileSwarmChannelPolicy({ members: plan.members }),
    );
    expect(closed("worker-a", "worker-b")).toBe("edge_not_allowed");
  });

  it("never allows an undeclared channel even when the edge is valid", () => {
    const compiled = compileSwarmChannelPolicy(plan);
    expect(evaluateChannelMessage(compiled, message({ channel: "control-plane" }))).toMatchObject({
      allowed: false,
      reason: "channel_not_declared",
    });
  });
});
