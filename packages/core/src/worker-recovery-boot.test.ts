import { describe, expect, it } from "vitest";
import {
  InMemoryAgentMailboxStore,
  InMemoryOmegaDelegatedWorkArtifactStore,
  InMemoryOmegaWorkerRecoverySessionStore,
  createAgentEndpoint,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  recoverOmegaWorkerSessionsFromArtifacts,
  recoveryRedeliveryId
} from "./index.js";

/**
 * `recoverOmegaWorkerSessionsFromArtifacts` is the boot-time reconciliation primitive: enumerate the
 * interactive-worker-session snapshots a crashed process persisted, build a plan, and apply it. These
 * tests prove the happy path (orphan re-delivered), the clean-boot no-op, and idempotency across a
 * second run (no double-delivery) — the properties a server depends on to recover automatically.
 */
describe("recoverOmegaWorkerSessionsFromArtifacts (boot-time reconciliation)", () => {
  const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
  const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });

  async function seedCrashedState() {
    const mailbox = new InMemoryAgentMailboxStore();
    const artifacts = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sessions = new InMemoryOmegaWorkerRecoverySessionStore();
    await mailbox.saveSession({
      id: "boot-session",
      objective: "Resume the work the crashed process was mid-flight on.",
      createdAt: "2026-06-11T00:00:00.000Z",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker", required: true }
      ]
    });
    await mailbox.appendDelivery({
      id: "boot-delivery",
      sessionId: "boot-session",
      message: {
        from: main,
        to: worker,
        intent: "delegation",
        content: "Recover this orphaned delivery on boot.",
        timestamp: "2026-06-11T00:01:00.000Z"
      },
      requiresAck: true
    });
    // The durable snapshot a crashed orchestrator leaves behind (what boot recovery enumerates).
    const interactive = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(await mailbox.snapshot("boot-session"), {
      capturedAt: "2026-06-11T00:01:00.000Z",
      status: "active"
    });
    await artifacts.save({ id: "boot-session-artifact", artifact: interactive }); // kind auto-derived
    return { mailbox, artifacts, sessions };
  }

  it("recovers persisted interactive sessions: builds a plan and re-delivers the orphan", async () => {
    const { mailbox, artifacts, sessions } = await seedCrashedState();
    const result = await recoverOmegaWorkerSessionsFromArtifacts({
      artifacts,
      mailbox,
      sessions,
      planOptions: { staleAfterMs: 1, at: "2026-06-11T01:00:00.000Z", planId: "boot-recovery-plan" }
    });
    expect(result).toBeDefined();
    expect(result!.recoveredSessionCount).toBe(1);
    expect(result!.execution.counts.redelivered).toBe(1);
    const redeliveryId = recoveryRedeliveryId(result!.plan.fingerprint, "boot-delivery");
    await expect(mailbox.getDelivery(redeliveryId)).resolves.toMatchObject({
      id: redeliveryId,
      parentDeliveryId: "boot-delivery",
      status: "queued"
    });
  });

  it("is a no-op on a clean boot (no persisted sessions → undefined, nothing re-delivered)", async () => {
    const mailbox = new InMemoryAgentMailboxStore();
    const artifacts = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sessions = new InMemoryOmegaWorkerRecoverySessionStore();
    const result = await recoverOmegaWorkerSessionsFromArtifacts({ artifacts, mailbox, sessions });
    expect(result).toBeUndefined();
  });

  it("is idempotent across a second boot recovery (no double-delivery)", async () => {
    const { mailbox, artifacts, sessions } = await seedCrashedState();
    const planOptions = { staleAfterMs: 1, at: "2026-06-11T01:00:00.000Z", planId: "boot-recovery-plan" } as const;
    const first = await recoverOmegaWorkerSessionsFromArtifacts({ artifacts, mailbox, sessions, planOptions });
    const second = await recoverOmegaWorkerSessionsFromArtifacts({ artifacts, mailbox, sessions, planOptions });
    expect(first!.execution.counts.redelivered).toBe(1);
    expect(second!.execution.counts.redelivered).toBe(0);
    expect(second!.execution.counts.alreadyRedelivered).toBe(1);
    // original + exactly one re-delivery, even though recovery ran twice.
    expect(await mailbox.listDeliveries({ sessionId: "boot-session" })).toHaveLength(2);
  });
});
