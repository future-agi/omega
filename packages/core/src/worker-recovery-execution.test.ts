import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  FileOmegaWorkerRecoverySessionStore,
  InMemoryOmegaWorkerRecoverySessionStore,
  InMemoryAgentMailboxStore,
  OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL,
  applyOmegaWorkerRecoveryPlan,
  createAgentEndpoint,
  createAgentMailboxSession,
  createOmegaWorkerRecoveryPlan,
  isOmegaWorkerRecoveryExecution,
  omegaWorkerRecoveryTransitionKey,
  parseOmegaWorkerRecoveryExecution,
  recoveryRedeliveryId,
  summarizeOmegaWorkerRecoveryExecution,
  type AgentMailboxStore,
  type OmegaWorkerRecoverySessionPort,
  type OmegaWorkerRecoveryTransition
} from "./index.js";

const NOW = "2026-06-02T01:00:00.000Z";
const RECENT = "2026-06-02T00:59:00.000Z";
const STALE = "2026-06-02T00:50:00.000Z";

const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" });
const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" });

/** In-memory recovery-transition port mirroring the store-level contract. */
class InMemoryRecoverySessionPort implements OmegaWorkerRecoverySessionPort {
  readonly transitions: OmegaWorkerRecoveryTransition[] = [];
  private readonly seen = new Set<string>();

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const key = `${transition.planId}::${transition.sessionId}::${transition.decision}`;
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.add(key);
    this.transitions.push(transition);
    return true;
  }
}

async function seedMailbox(): Promise<AgentMailboxStore> {
  const store = new InMemoryAgentMailboxStore();
  await store.saveSession(
    createAgentMailboxSession({
      id: "mbx-1",
      objective: "Coordinate a delegated loop.",
      createdAt: "2026-06-02T00:30:00.000Z",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker" }
      ]
    })
  );
  return store;
}

async function appendOriginal(store: AgentMailboxStore, id: string, msgId: string) {
  return store.appendDelivery({
    id,
    sessionId: "mbx-1",
    createdAt: "2026-06-02T00:31:00.000Z",
    message: {
      id: msgId,
      from: main,
      to: worker,
      intent: "delegation",
      content: `Do the work for ${id}.`,
      timestamp: "2026-06-02T00:31:00.000Z"
    },
    threadId: "thread-1",
    requiresAck: true
  });
}

describe("applyOmegaWorkerRecoveryPlan", () => {
  it("stores recovery transitions idempotently in memory", async () => {
    const sessions = new InMemoryOmegaWorkerRecoverySessionStore();
    const transition: OmegaWorkerRecoveryTransition = {
      sessionId: "s-memory",
      workerId: "agent:worker",
      decision: "restart",
      planId: "plan-memory",
      at: NOW
    };

    await expect(sessions.applyRecoveryTransition(transition)).resolves.toBe(true);
    await expect(sessions.applyRecoveryTransition(transition)).resolves.toBe(false);
    await expect(sessions.listTransitions()).resolves.toEqual([transition]);
    expect(omegaWorkerRecoveryTransitionKey(transition)).toBe("plan-memory::s-memory::restart");
  });

  it("stores recovery transitions idempotently on disk and survives reload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-worker-recovery-sessions-"));
    try {
      const storePath = path.join(root, "sessions.json");
      const first = new FileOmegaWorkerRecoverySessionStore(storePath);
      const transition: OmegaWorkerRecoveryTransition = {
        sessionId: "s-file",
        decision: "needs_input",
        planId: "plan-file",
        at: NOW
      };

      await expect(first.applyRecoveryTransition(transition)).resolves.toBe(true);
      await expect(first.applyRecoveryTransition(transition)).resolves.toBe(false);

      const second = new FileOmegaWorkerRecoverySessionStore(storePath);
      await expect(second.applyRecoveryTransition(transition)).resolves.toBe(false);
      await expect(second.listTransitions()).resolves.toEqual([transition]);

      const payload = JSON.parse(await readFile(storePath, "utf8")) as { keys?: string[] };
      expect(payload.keys).toEqual(["plan-file::s-file::needs_input"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("executes every decision branch: resume, restart (re-deliver), needs_input, terminal", async () => {
    const mailbox = await seedMailbox();
    await appendOriginal(mailbox, "d-orphan", "msg-orphan");

    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      staleAfterMs: 300_000,
      sessions: [
        { id: "s-resume", status: "active", lastActivityAt: RECENT },
        { id: "s-restart", status: "active", lastActivityAt: STALE, deliveryRefs: ["d-orphan"], workerId: "agent:worker" },
        { id: "s-block", status: "blocked", lastActivityAt: RECENT },
        { id: "s-fail", status: "failed", lastActivityAt: RECENT }
      ]
    });

    const sessions = new InMemoryRecoverySessionPort();
    const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });

    expect(execution.protocol).toBe(OMEGA_WORKER_RECOVERY_EXECUTION_PROTOCOL);
    expect(execution.at).toBe(NOW);
    expect(execution.counts).toMatchObject({
      resumed: 1,
      restarted: 1,
      needsInput: 1,
      terminal: 1,
      transitionsApplied: 4,
      redelivered: 1,
      alreadyRedelivered: 0,
      missing: 0
    });

    // The orphaned work was actually re-queued under a deterministic plan-scoped id.
    const expectedId = recoveryRedeliveryId(plan.fingerprint, "d-orphan");
    const requeued = await mailbox.getDelivery(expectedId);
    expect(requeued).toBeDefined();
    expect(requeued?.status).toBe("queued");
    expect(requeued?.parentDeliveryId).toBe("d-orphan");
    expect(requeued?.sessionId).toBe("mbx-1");

    // Every session decision was recorded through the port, carrying the worker id when present.
    expect(sessions.transitions).toHaveLength(4);
    const restartTransition = sessions.transitions.find((t) => t.sessionId === "s-restart");
    expect(restartTransition).toMatchObject({ decision: "restart", planId: plan.planId, workerId: "agent:worker", at: NOW });

    // Round-trips guard/parse + summary.
    expect(isOmegaWorkerRecoveryExecution(execution)).toBe(true);
    expect(parseOmegaWorkerRecoveryExecution(execution)).toBe(execution);
    expect(summarizeOmegaWorkerRecoveryExecution(execution)).toMatchObject({ planId: plan.planId });
    expect(() => parseOmegaWorkerRecoveryExecution({ protocol: "nope" })).toThrow();
  });

  it("is idempotent: applying the same plan twice does not double-deliver and re-records nothing", async () => {
    const mailbox = await seedMailbox();
    await appendOriginal(mailbox, "d-1", "msg-1");
    await appendOriginal(mailbox, "d-2", "msg-2");

    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      staleAfterMs: 300_000,
      sessions: [
        { id: "s-stale", status: "active", lastActivityAt: STALE, deliveryRefs: ["d-1", "d-2"] }
      ]
    });

    const sessions = new InMemoryRecoverySessionPort();
    const first = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
    expect(first.counts).toMatchObject({ redelivered: 2, alreadyRedelivered: 0, transitionsApplied: 1 });

    const deliveriesAfterFirst = await mailbox.listDeliveries({ sessionId: "mbx-1" });

    const second = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
    expect(second.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 2, restarted: 1, transitionsApplied: 0 });

    // No new deliveries appeared on the second apply.
    const deliveriesAfterSecond = await mailbox.listDeliveries({ sessionId: "mbx-1" });
    expect(deliveriesAfterSecond.length).toBe(deliveriesAfterFirst.length);

    // The session transition was recorded exactly once across both applies.
    expect(sessions.transitions).toHaveLength(1);

    // The receipts differ (the second honestly reports the already-redelivered state), but each
    // re-delivery resolves to the same deterministic id across both applies.
    expect(second.fingerprint).not.toBe(first.fingerprint);
    const firstIds = first.redeliveries.map((r) => r.redeliveryId).sort();
    const secondIds = second.redeliveries.map((r) => r.redeliveryId).sort();
    expect(secondIds).toEqual(firstIds);

    // Re-applying a third time stays at already_redelivered and still appends nothing new.
    const third = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });
    expect(third.fingerprint).toBe(second.fingerprint);
    expect(third.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 2 });
    expect((await mailbox.listDeliveries({ sessionId: "mbx-1" })).length).toBe(deliveriesAfterFirst.length);
  });

  it("records a missing outcome when an orphaned delivery is absent from the mailbox", async () => {
    const mailbox = await seedMailbox();
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      staleAfterMs: 300_000,
      sessions: [{ id: "s-stale", status: "active", lastActivityAt: STALE, deliveryRefs: ["ghost"] }]
    });

    const sessions = new InMemoryRecoverySessionPort();
    const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });

    expect(execution.counts).toMatchObject({ redelivered: 0, missing: 1, restarted: 1 });
    expect(execution.redeliveries[0]).toMatchObject({ deliveryId: "ghost", outcome: "missing" });
    expect(execution.redeliveries[0]?.redeliveryId).toBeUndefined();
    // No delivery should have been appended for a missing original.
    expect(await mailbox.listDeliveries({ sessionId: "mbx-1" })).toHaveLength(0);
  });

  it("is a no-op for an empty plan (no sessions, nothing to re-deliver)", async () => {
    const mailbox = await seedMailbox();
    const plan = createOmegaWorkerRecoveryPlan({ at: NOW, sessions: [] });
    const sessions = new InMemoryRecoverySessionPort();
    const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions });

    expect(execution.counts).toMatchObject({
      resumed: 0,
      restarted: 0,
      needsInput: 0,
      terminal: 0,
      transitionsApplied: 0,
      redelivered: 0,
      alreadyRedelivered: 0,
      missing: 0
    });
    expect(execution.redeliveries).toEqual([]);
    expect(execution.sessionOutcomes).toEqual([]);
    expect(sessions.transitions).toHaveLength(0);
    expect(await mailbox.listDeliveries({ sessionId: "mbx-1" })).toHaveLength(0);
  });

  it("honors an explicit deps.now over plan.at for the execution timestamp", async () => {
    const mailbox = await seedMailbox();
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      sessions: [{ id: "s", status: "active", lastActivityAt: RECENT }]
    });
    const sessions = new InMemoryRecoverySessionPort();
    const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions, now: "2026-06-02T02:00:00.000Z" });
    expect(execution.at).toBe("2026-06-02T02:00:00.000Z");
    expect(sessions.transitions[0]?.at).toBe("2026-06-02T02:00:00.000Z");
  });
});

describe("recovery does not hand out the same work twice (doc:560)", () => {
  async function recoverClaimedOrphan(mailbox: AgentMailboxStore): Promise<string> {
    await appendOriginal(mailbox, "d-orphan", "msg-orphan");
    // The worker claims the original and dies holding it.
    const claimed = await mailbox.claimNextDelivery({ sessionId: "mbx-1" }, worker, { now: "2026-06-02T00:32:00.000Z", leaseMs: 60_000 });
    expect(claimed?.id).toBe("d-orphan");
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      staleAfterMs: 300_000,
      sessions: [{ id: "s-restart", status: "active", lastActivityAt: STALE, deliveryRefs: ["d-orphan"], workerId: "agent:worker" }]
    });
    await applyOmegaWorkerRecoveryPlan(plan, { mailbox, sessions: new InMemoryRecoverySessionPort() });
    return recoveryRedeliveryId(plan.fingerprint, "d-orphan");
  }

  it("after recovery and lease expiry, claim returns only the copy (in memory)", async () => {
    const mailbox = await seedMailbox();
    const copyId = await recoverClaimedOrphan(mailbox);
    const later = { now: "2026-06-02T02:00:00.000Z" };
    const first = await mailbox.claimNextDelivery({ sessionId: "mbx-1" }, worker, later);
    const second = await mailbox.claimNextDelivery({ sessionId: "mbx-1" }, worker, later);
    expect(first?.id).toBe(copyId);
    expect(second).toBeUndefined();
    // The original stays for the audit trail.
    expect((await mailbox.getDelivery("d-orphan"))?.status).toBe("claimed");
  });

  it("after recovery and lease expiry, claim returns only the copy (on disk)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-recovery-claim-"));
    try {
      const mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
      await mailbox.saveSession(createAgentMailboxSession({
        id: "mbx-1",
        objective: "Coordinate a delegated loop.",
        createdAt: "2026-06-02T00:30:00.000Z",
        participants: [{ endpoint: main, role: "main", required: true }, { endpoint: worker, role: "worker" }]
      }));
      const copyId = await recoverClaimedOrphan(mailbox);
      const later = { now: "2026-06-02T02:00:00.000Z" };
      expect((await mailbox.claimNextDelivery({ sessionId: "mbx-1" }, worker, later))?.id).toBe(copyId);
      expect(await mailbox.claimNextDelivery({ sessionId: "mbx-1" }, worker, later)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
