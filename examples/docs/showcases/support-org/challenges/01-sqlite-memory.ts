// Challenge 1: keep the org's memory in a database-backed store. Only the function that opens the
// store changes; the agents, tools, refund desk and desk do not. This local fixture uses SQLite.
import { join } from "node:path";
import { SqliteVectorMemoryStore } from "@omega/core";
import { main as twoDays, type ScenarioOptions } from "../scenario.ts";

export function openOrgMemory(file = "support-memory.db") {
  return SqliteVectorMemoryStore.open(file, { tablePrefix: "support_memory" });
}

export async function main(options: ScenarioOptions) {
  const file = join(options.dir, "support-memory.db");
  return twoDays({ ...options, openMemory: () => openOrgMemory(file) });
}
