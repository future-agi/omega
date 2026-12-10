// `tokenBudget`, `now` and `log`: the three required fields of packContext.
import { createMemoryEventLog, createMemoryScopeRef, packContext } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const remember = (text: string, recordedAt: string) =>
    log.append({ kind: "claim", scope, producer, recordedAt, content: { text } });
  const branch = remember("Deploys run from the release branch.", "2026-09-24T09:00:00.000Z");
  const undo = remember("Roll back a deploy with the undo command.", "2026-09-10T09:00:00.000Z");
  const candidates = [branch, undo];

  const now = "2026-09-25T09:00:00.000Z";
  const today = packContext(candidates, { tokenBudget: 200, now, log });
  const nextMonth = "2026-10-25T09:00:00.000Z";
  const month = packContext(candidates, { tokenBudget: 200, now: nextMonth, log }); // (1)
  log.append({ kind: "delete", scope, producer, targetEventId: undo.id, reason: "wrong command" });
  const afterDelete = packContext(candidates, { tokenBudget: 200, now, log }); // (2)

  let refused = "";
  try {
    packContext(candidates, { tokenBudget: 0, now, log }); // (3)
  } catch (error) {
    refused = (error as { code?: string }).code ?? "";
  }
  return { today, month, afterDelete, refused };
}

if (process.argv[1] === import.meta.filename) await main();
