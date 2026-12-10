// A worker loop on the mailbox: claim the next delivery addressed to this agent, hand its message
// to an agent run, and close the delivery with the answer and the run's trace as evidence.
import {
  InMemoryAgentMailboxStore,
  finalText,
  runAgent,
  type AgentMailboxStore
} from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };

export async function workOnce(store: AgentMailboxStore, sessionId: string, model: string) {
  const delivery = await store.claimNextDelivery( // (1)
    { sessionId, toId: worker.id },
    worker,
    { leaseMs: 5 * 60_000 }
  );
  if (delivery === undefined) return undefined; // (2)
  const { content } = delivery.message;
  try {
    const result = await runAgent( // (3)
      { name: "Release writer", instructions: "Answer with one line of release notes.", model },
      typeof content === "string" ? content : JSON.stringify(content)
    );
    return await store.acknowledgeDelivery(delivery.id, { // (4)
      status: "handled",
      by: worker,
      summary: finalText(result),
      evidenceRefs: [`trace:${result.traceId}`]
    });
  } catch (error) {
    return await store.acknowledgeDelivery(delivery.id, { // (5)
      status: "failed",
      by: worker,
      summary: (error as Error).message
    });
  }
}

export async function main(model = "openai:gpt-4o-mini") {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Ship 2.4.0",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }]
  });
  await store.appendDelivery({
    sessionId: session.id,
    message: { from: lead, to: worker, intent: "delegation",
      content: "Upload retries now back off exponentially." }
  });
  const done = await workOnce(store, session.id, model);
  const idle = await workOnce(store, session.id, model);
  console.log(`delivery: ${done?.status}, summary: ${done?.acknowledgement?.summary}`);
  console.log(`next claim: ${idle === undefined ? "nothing queued" : idle.id}`);
  return { done, idle, snapshot: await store.snapshot(session.id) };
}

if (process.argv[1] === import.meta.filename) await main();
