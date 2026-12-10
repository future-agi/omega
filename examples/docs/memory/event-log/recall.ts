// Recall from the event log: pack a scope's content events into a token budget. Deleted and
// redacted events never reach the pack; each is listed in `dropped` with its reason.
import { createMemoryEventLog, createMemoryScopeRef, packContext } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "conversation" } as const;

export async function main() {
  const log = createMemoryEventLog({ now: () => "2026-09-20T12:00:00.000Z" });
  const say = (text: string) => log.append({ kind: "observe", scope, producer, content: { text } });
  say("Ada prefers email.");
  const phone = say("Ada's phone is 555 0100.");
  const city = say("Ada lives in Porto.");
  say("Ada asked for a copy of every invoice since January, sent to her billing address.");
  log.append({ kind: "redact", scope, producer, targetEventId: phone.id, reason: "PII" });
  log.append({ kind: "delete", scope, producer, targetEventId: city.id, reason: "moved" });

  const candidates =
    log.listScope?.(scope.id, { kinds: ["observe", "claim", "lesson"] }) ?? []; // (1)
  const pack = packContext(candidates, {
    log, // (2)
    now: "2026-09-25T12:00:00.000Z",
    tokenBudget: 60 // (3)
  });
  for (const item of pack.items) console.log(`packed: ${item.content}`);
  for (const drop of pack.dropped) console.log(`dropped: ${drop.reason}`);
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();
