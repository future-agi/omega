// Options example: AgentMailboxDeliveryFilter as the first argument of claimNextDelivery. The
// claim takes the lowest sequence that matches; it sets availableOnly itself and ignores the
// filter's now.
import { InMemoryAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead" };
const worker = { id: "agent:worker" };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

async function queue(ids: string[], availableAt?: string) {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Nightly jobs",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("09:00")
  });
  for (const id of ids) {
    await store.appendDelivery({
      sessionId: session.id,
      createdAt: at("09:00"),
      ...(availableAt ? { availableAt } : {}),
      message: { id, timestamp: at("09:00"), from: lead, to: worker, intent: "request",
        content: id }
    });
  }
  return { store, sessionId: session.id };
}

export async function main() {
  const plain = await queue(["job-1", "job-2", "job-3"]);
  const first = await plain.store.claimNextDelivery( // (1)
    { sessionId: plain.sessionId }, worker, { now: at("09:30") });

  const limited = await queue(["job-1", "job-2", "job-3"]);
  const newest = await limited.store.claimNextDelivery( // (2)
    { sessionId: limited.sessionId, limit: 1 }, worker, { now: at("09:30") });

  const tonight = await queue(["job-4"], at("22:00"));
  const filterNow = await tonight.store.claimNextDelivery( // (3)
    { sessionId: tonight.sessionId, now: at("23:00") }, worker, { now: at("09:30") });
  const optionNow = await tonight.store.claimNextDelivery(
    { sessionId: tonight.sessionId }, worker, { now: at("23:00") });
  return {
    noLimit: first?.message.id,
    limitOne: newest?.message.id,
    nowInTheFilter: filterNow?.message.id ?? "nothing to claim",
    nowInTheOptions: optionNow?.message.id ?? "nothing to claim"
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
