// The smallest event log: append two events to a JSONL file, open the file again and verify it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

const tempFile = () => join(mkdtempSync(join(tmpdir(), "omega-log-")), "events.jsonl");

export async function main(filePath = tempFile()) {
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "support-agent", source: "conversation" } as const;

  const log = createMemoryEventLog({ filePath }); // (1)
  log.append({ kind: "observe", scope, producer, content: { text: "Ada prefers morning calls." } });
  log.append({ kind: "claim", scope, producer, content: { text: "Ada's team ships Thursdays." } });
  log.close?.();

  const reopened = createMemoryEventLog({ filePath }); // (2)
  const verification = reopened.verifyChain(); // (3)
  console.log(`reopened: ${reopened.list().length} events, chain ok: ${verification.ok}`);
  for (const event of reopened.list()) {
    const tier = reopened.effectiveTier(event.id); // (4)
    console.log(`seq ${event.seq} ${event.kind} (${tier}): ${event.content?.text}`);
  }
  return { events: reopened.list(), verification };
}

if (process.argv[1] === import.meta.filename) await main();
