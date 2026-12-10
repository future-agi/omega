// `perScopeLimit`: take at most N of the most recent candidates from each visible scope.
import { createMemoryEventLog, createMemoryScopeRef, selectPackCandidatesFrom } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const producer = { id: "ops-bot", source: "learning" } as const;
  const ops = createMemoryScopeRef({ id: "ops", scope: "workspace", workspaceId: "acme" });
  const sales = createMemoryScopeRef({ id: "sales", scope: "workspace", workspaceId: "acme" });
  for (const [scope, text] of [
    [ops, "ops note 1"], [ops, "ops note 2"], [ops, "ops note 3"], [sales, "sales note 1"]
  ] as const) {
    log.append({ kind: "claim", scope, producer, content: { text } });
  }
  const visible = new Set(["ops", "sales"]);
  const texts = (events: ReturnType<typeof selectPackCandidatesFrom>) =>
    events.map((event) => event.content?.text);

  return {
    all: texts(selectPackCandidatesFrom(log, visible)), // (1)
    latestTwo: texts(selectPackCandidatesFrom(log, visible, { perScopeLimit: 2 })), // (2)
    opsOnly: texts(selectPackCandidatesFrom(log, new Set(["ops"])))
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
