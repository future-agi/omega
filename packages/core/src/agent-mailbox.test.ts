import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  agentMailboxDeliveryInteractionEventToJson,
  agentMailboxDeliveryToJson,
  createAgentEndpoint,
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  filterAgentMailboxDeliveries,
  summarizeAgentMailboxDelivery,
  summarizeAgentMailboxSession
} from "./index.js";

describe("agent mailbox", () => {
  it("opens durable sessions, claims worker deliveries, and records acknowledgements", async () => {
    const main = createAgentEndpoint({
      id: "agent:main",
      kind: "agent",
      agentId: "main",
      name: "Main Agent"
    });
    const worker = createAgentEndpoint({
      id: "agent:worker",
      kind: "subagent",
      agentId: "worker",
      name: "Worker Agent"
    });
    const store = new InMemoryAgentMailboxStore();
    const session = await store.saveSession(createAgentMailboxSession({
      id: "mailbox-session",
      objective: "Coordinate a delegated implementation loop.",
      createdAt: "2026-06-01T10:00:00.000Z",
      conversationId: "conversation-1",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker", capabilities: ["code_edit", "test_execution"] }
      ],
      policy: { requireAcknowledgement: true, defaultClaimLeaseMs: 60_000 }
    }));

    const delegation = await store.appendDelivery({
      id: "delivery-delegate",
      sessionId: session.id,
      createdAt: "2026-06-01T10:01:00.000Z",
      message: {
        id: "msg-delegate",
        conversationId: "conversation-1",
        from: main,
        to: worker,
        intent: "delegation",
        priority: "high",
        confidentiality: "internal",
        content: "Implement the mailbox store and return proof.",
        timestamp: "2026-06-01T10:01:00.000Z"
      },
      threadId: "thread-implementation",
      requiresAck: true
    });
    const status = await store.appendDelivery({
      id: "delivery-status",
      sessionId: session.id,
      createdAt: "2026-06-01T10:02:00.000Z",
      message: {
        id: "msg-status",
        conversationId: "conversation-1",
        from: worker,
        to: main,
        intent: "status",
        content: { state: "accepted", plan: ["implement", "test"] },
        timestamp: "2026-06-01T10:02:00.000Z"
      },
      threadId: "thread-implementation"
    });

    expect(delegation.sequence).toBe(1);
    expect(status.sequence).toBe(2);
    expect(await store.listDeliveries({ toId: worker.id, status: "queued" })).toEqual([
      expect.objectContaining({ id: "delivery-delegate" })
    ]);

    const claimed = await store.claimNextDelivery(
      { sessionId: session.id, toId: worker.id },
      worker,
      { now: "2026-06-01T10:03:00.000Z", leaseMs: 30_000 }
    );
    expect(claimed).toMatchObject({
      id: "delivery-delegate",
      status: "claimed",
      attempts: 1,
      claimedBy: { id: "agent:worker" },
      claimExpiresAt: "2026-06-01T10:03:30.000Z"
    });

    const acknowledged = await store.acknowledgeDelivery("delivery-delegate", {
      by: worker,
      status: "handled",
      at: "2026-06-01T10:04:00.000Z",
      summary: "Implemented and tested.",
      evidenceRefs: ["proof:mailbox-test"],
      artifactRefs: ["artifact:patch"]
    });
    expect(agentMailboxDeliveryToJson(acknowledged)).toMatchObject({
      status: "acknowledged",
      acknowledgement: {
        status: "handled",
        summary: "Implemented and tested.",
        evidenceRefs: ["proof:mailbox-test"],
        artifactRefs: ["artifact:patch"]
      },
      evidenceRefs: expect.arrayContaining(["proof:mailbox-test", "artifact:patch"])
    });

    const snapshot = await store.snapshot(session.id);
    expect(snapshot.summary).toMatchObject({
      deliveryCount: 2,
      acknowledgedCount: 1,
      pendingCount: 1,
      lastSequence: 2
    });
    expect(summarizeAgentMailboxSession(snapshot.session, snapshot.deliveries)).toMatchObject({
      participantCount: 2,
      roles: expect.arrayContaining(["main", "worker"])
    });
    expect(summarizeAgentMailboxDelivery(acknowledged, "2026-06-01T10:04:00.000Z")).toMatchObject({
      intent: "delegation",
      fromId: "agent:main",
      toId: "agent:worker",
      claimExpired: false
    });
    expect(agentMailboxDeliveryInteractionEventToJson(acknowledged)).toMatchObject({
      kind: "agent.message.sent",
      metadata: {
        mailboxSessionId: "mailbox-session",
        mailboxDeliveryId: "delivery-delegate",
        mailboxSequence: 1,
        mailboxStatus: "acknowledged"
      }
    });
  });

  it("round-trips through a file store and reclaims expired delivery leases", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-"));
    try {
      const storePath = path.join(dir, "mailboxes.json");
      const main = createAgentEndpoint({ id: "agent:main", kind: "agent" });
      const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent" });
      const backupWorker = createAgentEndpoint({ id: "agent:backup", kind: "subagent" });
      const store = new FileAgentMailboxStore(storePath);
      const session = await store.saveSession({
        id: "mailbox-file-session",
        objective: "Persist and recover work delivery.",
        createdAt: "2026-06-01T11:00:00.000Z",
        participants: [
          { endpoint: main, role: "main" },
          { endpoint: worker, role: "worker" },
          { endpoint: backupWorker, role: "worker" }
        ]
      });
      await store.appendDelivery(createAgentMailboxDelivery({
        id: "delivery-file",
        sessionId: session.id,
        createdAt: "2026-06-01T11:01:00.000Z",
        message: {
          id: "msg-file",
          from: main,
          to: worker,
          intent: "request",
          content: "Claim me, then let the lease expire.",
          timestamp: "2026-06-01T11:01:00.000Z"
        }
      }));
      await expect(store.claimNextDelivery(
        { sessionId: session.id, toId: worker.id },
        worker,
        { now: "2026-06-01T11:02:00.000Z", leaseMs: 10_000 }
      )).resolves.toMatchObject({
        status: "claimed",
        claimedBy: { id: "agent:worker" },
        claimExpiresAt: "2026-06-01T11:02:10.000Z"
      });

      const reloaded = new FileAgentMailboxStore(storePath);
      await expect(reloaded.listSessions({ participantId: backupWorker.id })).resolves.toEqual([
        expect.objectContaining({ id: "mailbox-file-session" })
      ]);
      await expect(reloaded.claimNextDelivery(
        { sessionId: session.id, toId: worker.id },
        backupWorker,
        { now: "2026-06-01T11:03:00.000Z", leaseMs: 20_000, metadata: { takeover: true } }
      )).resolves.toMatchObject({
        id: "delivery-file",
        status: "claimed",
        attempts: 2,
        claimedBy: { id: "agent:backup" },
        metadata: { takeover: true }
      });
      expect(filterAgentMailboxDeliveries(await reloaded.listDeliveries(), {
        claimedById: backupWorker.id,
        availableOnly: true,
        now: "2026-06-01T11:03:01.000Z"
      })).toEqual([
        expect.objectContaining({ id: "delivery-file" })
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
