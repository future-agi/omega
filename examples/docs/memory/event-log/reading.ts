// Reading the log: every event in order, one scope's events with `listScope`, and one event by id.
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

const ada = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const bob = createMemoryScopeRef({ id: "user:bob", scope: "user", userId: "bob" });
const producer = { id: "desk", source: "user" } as const;

export async function main() {
  const log = createMemoryEventLog();
  for (const [scope, text] of [[ada, "a1"], [bob, "b1"], [ada, "a2"], [ada, "a3"]] as const) {
    log.append({ kind: "observe", scope, producer, content: { text } });
  }
  const first = log.list()[0]!;
  log.append({ kind: "redact", scope: ada, producer, targetEventId: first.id, reason: "typo" });

  const text = (events: readonly { content?: { text?: string }; kind: string }[]) =>
    events.map((event) => event.content?.text ?? event.kind);
  return {
    all: text(log.list()), // (1)
    ada: text(log.listScope?.("user:ada") ?? []), // (2)
    adaContent: text(log.listScope?.("user:ada", { kinds: ["observe"] }) ?? []),
    adaLatestTwo: text(log.listScope?.("user:ada", { kinds: ["observe"], limit: 2 }) ?? []), // (3)
    byId: log.getEvent(first.id)?.content?.text // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
