// Challenge 1: keep the org's memory in a SQLite file instead of PostgreSQL. Only the function that
// opens the store changes; the agents, tools, refund desk and desk do not.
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
