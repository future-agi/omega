// Options example: CreateAgentMailboxDeliveryInput, the fields that make a delivery's identity:
// sessionId, message, sequence, id, createdAt and updatedAt.
import { InMemoryAgentMailboxStore, type CreateAgentMailboxDeliveryInput } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at
  });
  const input: CreateAgentMailboxDeliveryInput = {
    sessionId: session.id, // (1)
    message: { id: "m1", timestamp: at, from: lead, to: worker, intent: "delegation",
      content: "Fix test_upload_retry" },
    createdAt: at
  };
  const first = await store.appendDelivery(input); // (2)
  const second = await store.appendDelivery(input);
  const pinned = { ...input, sequence: 10 }; // (3)
  const third = await store.appendDelivery(pinned);
  const repeat = await store.appendDelivery(pinned);
  const named = await store.appendDelivery({ ...input, id: "work-1", sequence: 20 }); // (4)
  const conflict = await store
    .appendDelivery({ ...input, id: "work-1", sequence: 21 })
    .catch((error: Error) => error.message.split(":")[0]);
  const noSession = await store
    .appendDelivery({ ...input, sessionId: "ambs-unknown" })
    .catch((error: Error) => error.message);
  return {
    sameInputTwice: [first, second].map((delivery) => `${delivery.id} #${delivery.sequence}`),
    pinnedSequenceTwice: { sameDelivery: repeat.id === third.id, sequence: third.sequence },
    named: `${named.id} #${named.sequence}`,
    conflict,
    noSession,
    updatedAt: first.updatedAt, // (5)
    count: (await store.listDeliveries({ sessionId: session.id })).length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
