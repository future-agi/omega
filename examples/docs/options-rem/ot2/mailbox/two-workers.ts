// Two worker processes share one mailbox file. Each claims deliveries until none is left, and the
// lock beside the file hands every delivery to exactly one of them.
import { fork } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FileAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const pool = { id: "agent:workers", kind: "agent" as const };

async function drain(file: string, sessionId: string, workerId: string) {
  const store = new FileAgentMailboxStore(file); // (1)
  const me = { id: workerId, kind: "agent" as const };
  const handled: string[] = [];
  let delivery = await store.claimNextDelivery({ sessionId, toId: pool.id }, me);
  while (delivery !== undefined) {
    await sleep(20); // the work itself
    await store.acknowledgeDelivery(delivery.id, { status: "handled", by: me });
    handled.push(String(delivery.message.content));
    delivery = await store.claimNextDelivery({ sessionId, toId: pool.id }, me);
  }
  return handled;
}

function startWorker(file: string, sessionId: string, workerId: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = fork(import.meta.filename, ["drain", file, sessionId, workerId]); // (2)
    child.once("message", (handled) => resolve(handled as string[]));
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || reject(new Error(`${workerId} exited ${code}`)));
  });
}

export async function main() {
  const file = join(mkdtempSync(join(tmpdir(), "omega-mailbox-")), "agent-mailboxes.json");
  const store = new FileAgentMailboxStore(file);
  const session = await store.saveSession({
    objective: "Resize every product image",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: pool, role: "worker" }]
  });
  for (let n = 1; n <= 12; n += 1) {
    await store.appendDelivery({ sessionId: session.id,
      message: { from: lead, to: pool, intent: "delegation", content: `image-${n}` } });
  }
  const [first, second] = await Promise.all([ // (3)
    startWorker(file, session.id, "agent:worker-1"),
    startWorker(file, session.id, "agent:worker-2")
  ]);
  const handled = [...first, ...second];
  const { deliveries, summary } = await store.snapshot(session.id); // (4)
  console.log(`handled: ${handled.length}, by both: ${handled.length - new Set(handled).size}`);
  console.log(`acknowledged: ${summary.acknowledgedCount} of ${summary.deliveryCount}`);
  return { first, second, deliveries };
}

if (process.argv[2] === "drain") { // (5)
  const [file, sessionId, workerId] = process.argv.slice(3) as [string, string, string];
  process.send?.(await drain(file, sessionId, workerId));
} else if (process.argv[1] === import.meta.filename) {
  await main();
}
