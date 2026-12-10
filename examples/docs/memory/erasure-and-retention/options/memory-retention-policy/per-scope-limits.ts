// MemoryRetentionPolicy.rules: maxEvents counts each scope on its own; maxEventsPerKind counts the whole kind.
import { applyRetentionPolicy, createMemoryScopeRef } from "@omega/memory";
import { newLog, producer } from "../../event-log-helpers.ts";

const ada = createMemoryScopeRef({ id: "user-ada", scope: "user", orgId: "acme", userId: "ada" });
const bob = createMemoryScopeRef({ id: "user-bob", scope: "user", orgId: "globex", userId: "bob" });

function twoTenants() {
  const log = newLog();
  for (const [id, scope] of [["ada-1", ada], ["ada-2", ada]] as const) {
    log.append({ id, kind: "observe", scope, producer, content: { text: `${id}'s note` } });
  }
  for (const id of ["bob-1", "bob-2", "bob-3", "bob-4"]) {
    log.append({ id, kind: "observe", scope: bob, producer, content: { text: `${id}'s note` } }); // (1)
  }
  return log;
}

export async function main() {
  const now = () => "2026-09-24T12:00:00.000Z";
  const perScope = applyRetentionPolicy(twoTenants(), { rules: { user: { maxEvents: 2 } } }, { now }); // (2)
  const perKind = applyRetentionPolicy(twoTenants(), { rules: { user: { maxEventsPerKind: 3 } } }, { now }); // (3)

  console.log(`maxEvents 2: tombstoned [${perScope.tombstoned.join(", ")}]`);
  console.log(`maxEventsPerKind 3: tombstoned [${perKind.tombstoned.join(", ")}]`);
  return { perScope, perKind };
}

if (process.argv[1] === import.meta.filename) await main();
