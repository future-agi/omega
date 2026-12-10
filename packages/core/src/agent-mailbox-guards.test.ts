import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentMailboxGuardError,
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  isAgentMailboxGuardError,
  isTerminalAgentMailboxSessionStatus,
  type AgentMailboxStore
} from "./index.js";

async function openSession(store: AgentMailboxStore) {
  return store.saveSession({
    objective: "guard tests",
    participants: [
      { endpoint: { id: "agent:main" }, role: "main" },
      { endpoint: { id: "agent:worker" }, role: "worker" },
      { endpoint: { id: "agent:observer" }, role: "observer" }
    ]
  });
}

async function sendAndClaim(store: AgentMailboxStore, sessionId: string) {
  await store.appendDelivery({
    sessionId,
    message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "work" }
  });
  const claimed = await store.claimNextDelivery({ sessionId, toId: "agent:worker" }, { id: "agent:worker" });
  return claimed!;
}

describe("agent mailbox acknowledgement authorization (OMEGA-QA-030)", () => {
  it("refuses an acknowledgement from an agent that does not hold the claim", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await sendAndClaim(store, session.id);
    await expect(store.acknowledgeDelivery(delivery.id, { by: { id: "agent:observer" }, status: "handled" }))
      .rejects.toThrow(AgentMailboxGuardError);
    const unchanged = await store.getDelivery(delivery.id);
    expect(unchanged?.status).toBe("claimed");
    expect(unchanged?.claimedBy?.id).toBe("agent:worker");
    expect(unchanged?.acknowledgement).toBeUndefined();
  });

  it("carries a typed code and the two agent ids", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await sendAndClaim(store, session.id);
    const error = await store.acknowledgeDelivery(delivery.id, { by: { id: "agent:observer" }, status: "handled" })
      .catch((caught: unknown) => caught);
    expect(isAgentMailboxGuardError(error)).toBe(true);
    expect((error as AgentMailboxGuardError).code).toBe("agent_mailbox_acknowledgement_not_claimant");
    expect((error as AgentMailboxGuardError).details).toMatchObject({
      claimedBy: "agent:worker",
      acknowledgedBy: "agent:observer"
    });
  });

  it("lets the claimant acknowledge", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await sendAndClaim(store, session.id);
    const acknowledged = await store.acknowledgeDelivery(delivery.id, { by: { id: "agent:worker" }, status: "handled" });
    expect(acknowledged.status).toBe("acknowledged");
    expect(acknowledged.acknowledgement?.by.id).toBe("agent:worker");
  });

  it("lets an unclaimed delivery be acknowledged by its recipient", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "work" }
    });
    const acknowledged = await store.acknowledgeDelivery(delivery.id, { by: { id: "agent:worker" }, status: "handled" });
    expect(acknowledged.status).toBe("acknowledged");
  });

  it("allows an explicit takeover and leaves a self-consistent receipt", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await sendAndClaim(store, session.id);
    const acknowledged = await store.acknowledgeDelivery(
      delivery.id,
      { by: { id: "agent:observer" }, status: "handled" },
      { takeover: { reason: "worker crashed mid-task" } }
    );
    expect(acknowledged.acknowledgement?.by.id).toBe("agent:observer");
    // The claim moves with the acknowledgement: claimedBy must never disagree with it.
    expect(acknowledged.claimedBy?.id).toBe("agent:observer");
    expect(acknowledged.metadata?.claimTakeover).toMatchObject({
      from: "agent:worker",
      to: "agent:observer",
      reason: "worker crashed mid-task"
    });
  });

  it("refuses a takeover with a blank reason", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    const delivery = await sendAndClaim(store, session.id);
    await expect(store.acknowledgeDelivery(
      delivery.id,
      { by: { id: "agent:observer" }, status: "handled" },
      { takeover: { reason: "   " } }
    )).rejects.toThrow(AgentMailboxGuardError);
  });

  it("holds in the file store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-guard-"));
    try {
      const store = new FileAgentMailboxStore(path.join(dir, "mb.json"));
      const session = await openSession(store);
      const delivery = await sendAndClaim(store, session.id);
      await expect(store.acknowledgeDelivery(delivery.id, { by: { id: "agent:observer" }, status: "handled" }))
        .rejects.toThrow(AgentMailboxGuardError);
      expect((await store.getDelivery(delivery.id))?.status).toBe("claimed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("agent mailbox archive boundary (OMEGA-QA-032)", () => {
  it("refuses a new delivery on an archived session", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "first" }
    });
    await store.closeSession(session.id, { status: "archived" });
    const error = await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "after archive" }
    }).catch((caught: unknown) => caught);
    expect(isAgentMailboxGuardError(error)).toBe(true);
    expect((error as AgentMailboxGuardError).code).toBe("agent_mailbox_session_archived");
    const snapshot = await store.snapshot(session.id);
    expect(snapshot.summary.deliveryCount).toBe(1);
    expect(snapshot.summary.lastSequence).toBe(1);
  });

  it("refuses a new delivery on a closed session", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    await store.closeSession(session.id, { status: "closed" });
    const error = await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "after close" }
    }).catch((caught: unknown) => caught);
    expect((error as AgentMailboxGuardError).code).toBe("agent_mailbox_session_closed");
  });

  it("still accepts work on a paused session, which is not terminal", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    await store.closeSession(session.id, { status: "paused" });
    const delivery = await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "while paused" }
    });
    expect(delivery.status).toBe("queued");
  });

  it("accepts work again once an archived session is reopened", async () => {
    const store = new InMemoryAgentMailboxStore();
    const session = await openSession(store);
    await store.closeSession(session.id, { status: "archived" });
    await store.closeSession(session.id, { status: "open" });
    const delivery = await store.appendDelivery({
      sessionId: session.id,
      message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "reopened" }
    });
    expect(delivery.sequence).toBe(1);
  });

  it("holds in the file store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-archive-"));
    try {
      const store = new FileAgentMailboxStore(path.join(dir, "mb.json"));
      const session = await openSession(store);
      await store.closeSession(session.id, { status: "archived" });
      await expect(store.appendDelivery({
        sessionId: session.id,
        message: { from: { id: "agent:main" }, to: { id: "agent:worker" }, intent: "delegation", content: "after archive" }
      })).rejects.toThrow(AgentMailboxGuardError);
      expect((await store.snapshot(session.id)).summary.deliveryCount).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the terminal statuses", () => {
    expect(isTerminalAgentMailboxSessionStatus("archived")).toBe(true);
    expect(isTerminalAgentMailboxSessionStatus("closed")).toBe(true);
    expect(isTerminalAgentMailboxSessionStatus("paused")).toBe(false);
    expect(isTerminalAgentMailboxSessionStatus("open")).toBe(false);
  });
});
