// Appending events: content events carry what was learned; control events act on one. `delete`
// hides an event from every read, `redact` keeps the event but withholds its content.
import { createMemoryEventLog, createMemoryScopeRef, MemoryEventLogError } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "conversation" } as const;

export async function main() {
  const log = createMemoryEventLog();
  const phone = log.append({ kind: "observe", scope, producer, content: { text: "555 0100" } });
  const plan = log.append({ kind: "observe", scope, producer, content: { data: { plan: "pro" } } });
  const old = log.append({ kind: "claim", scope, producer, content: { text: "Lives in Porto." } });

  log.append({ kind: "redact", scope, producer, targetEventId: phone.id, reason: "PII" }); // (1)
  log.append({ kind: "delete", scope, producer, targetEventId: old.id, reason: "moved" }); // (2)

  let missingReason = "";
  try {
    log.append({ kind: "delete", scope, producer, targetEventId: plan.id }); // (3)
  } catch (error) {
    missingReason = (error as MemoryEventLogError).code;
  }

  return {
    seqs: log.list().map((event) => `${event.seq}:${event.kind}`), // (4)
    redacted: log.isRedacted(phone.id),
    deleted: log.isDeleted(old.id),
    tombstones: log.listTombstones().map((t) => `${t.kind} ${t.targetEventId === old.id}`),
    chain: log.verifyChain().ok,
    missingReason
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
