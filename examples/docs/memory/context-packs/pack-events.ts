// Pack the governed event log's memories under a token budget: every item carries its citation, and
// every candidate that is left out is reported with the reason.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  packContext,
  renderCitations,
  selectPackCandidatesFrom
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog(); // (1)
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const remember = (id: string, text: string, recordedAt: string) =>
    log.append({ id, kind: "claim", scope, producer, recordedAt, content: { text } });
  remember("mev_branch", "Deploys run from the release branch.", "2026-09-24T09:00:00.000Z");
  remember("mev_undo", "Roll back a deploy with the undo command.", "2026-09-10T09:00:00.000Z");
  remember("mev_ticket", "Every deploy needs a change ticket.", "2026-07-01T09:00:00.000Z");
  remember("mev_secret", "The staging password is hunter2.", "2026-09-24T10:00:00.000Z");
  log.append({ kind: "redact", scope, producer, targetEventId: "mev_secret", reason: "secret" }); // (2)

  const candidates = selectPackCandidatesFrom(log, new Set(["ops"])); // (3)
  const pack = packContext(candidates, {
    tokenBudget: 80,
    now: "2026-09-25T09:00:00.000Z",
    log
  }); // (4)
  for (const item of pack.items) console.log(item.content);
  console.log(renderCitations(pack.items.map((item) => item.citation))); // (5)
  for (const drop of pack.dropped) console.log(`dropped ${drop.eventId}: ${drop.reason}`);
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();
