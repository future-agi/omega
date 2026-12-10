// The agent mailbox from code: a lead delegates, a worker claims the work and acknowledges it with
// evidence, and a second store instance reads the session back from the same file.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };

export async function main() {
  const file = join(mkdtempSync(join(tmpdir(), "omega-mailbox-")), "agent-mailboxes.json");
  const store = new FileAgentMailboxStore(file); // (1)
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }]
  });
  const sent = await store.appendDelivery({ // (2)
    sessionId: session.id,
    message: { from: lead, to: worker, intent: "delegation", content: "Fix test_upload_retry" }
  });
  const claimed = await store.claimNextDelivery( // (3)
    { sessionId: session.id, toId: worker.id },
    worker
  );
  const done = await store.acknowledgeDelivery(sent.id, { // (4)
    status: "handled",
    by: worker,
    summary: "Added a retry with backoff",
    evidenceRefs: ["ci:run/5120"]
  });
  const { summary } = await new FileAgentMailboxStore(file).snapshot(session.id); // (5)
  console.log(`claimed: ${claimed?.id === sent.id}, attempt ${claimed?.attempts}`);
  console.log(`delivery: ${done.status}, evidence ${done.evidenceRefs.join(", ")}`);
  console.log(`session: ${summary.deliveryCount} sent, ${summary.acknowledgedCount} acknowledged`);
  return { session, sent, claimed, done, summary };
}

if (process.argv[1] === import.meta.filename) await main();
