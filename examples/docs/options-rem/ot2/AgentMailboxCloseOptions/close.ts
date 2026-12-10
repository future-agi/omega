// Options example: AgentMailboxCloseOptions. closeSession(id, options) moves a session to closed,
// archived, paused or open, and adds evidence and metadata.
import { InMemoryAgentMailboxStore, isAgentMailboxGuardError } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;
const work = (id: string) => ({
  id, timestamp: at("09:00"), from: lead, to: worker, intent: "delegation", content: id
} as const);
const refusal = (error: unknown) => (isAgentMailboxGuardError(error) ? error.code : "other error");

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }],
    createdAt: at("09:00"),
    evidenceRefs: ["pr:512"],
    metadata: { team: "platform" }
  });
  const send = (id: string) =>
    store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"), message: work(id) });
  const queued = await send("task-1");

  const closed = await store.closeSession(session.id, { // (1)
    updatedAt: at("10:00"),
    evidenceRefs: ["ci:run/5120"],
    metadata: { closedBy: "agent:lead" }
  });
  const whileClosed = await send("task-2").catch(refusal);
  const leftover = await store.claimNextDelivery({ sessionId: session.id }, worker, {
    now: at("10:01")
  });
  const paused = await store.closeSession(session.id, { status: "paused", updatedAt: at("10:02") });
  const whilePaused = await send("task-3").then((delivery) => delivery.status);
  await store.closeSession(session.id, { status: "archived", updatedAt: at("10:03") });
  const whileArchived = await send("task-4").catch(refusal);
  const reopened = await store.closeSession(session.id, { status: "open", updatedAt: at("10:04") });
  const unknown = await store.closeSession("ambs-unknown").catch((error: Error) => error.message);
  return {
    closed: {
      status: closed.status,
      updatedAt: closed.updatedAt,
      evidenceRefs: closed.evidenceRefs,
      metadata: closed.metadata
    },
    whileClosed,
    leftoverStillClaimable: leftover?.id === queued.id, // (2)
    paused: paused.status,
    whilePaused,
    whileArchived,
    reopened: reopened.status,
    unknown
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
