// Tutorial "Build a chatbot that remembers", step 4: switch the store. The same memory in a JSON
// file and in a database-backed fixture gives the chatbot the same recall, because every store hands
// its records to the same ranking code in your process. Production chat history should use TrajectDB
// or a database service you operate; this SQLite fixture keeps the keyless check deterministic.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProviderFromModel,
  FileMemoryStore,
  seedMemoryStoreExact,
  SqliteVectorMemoryStore,
  type MemoryStore,
  type ModelProvider
} from "@future-agi/omega-core";
import { send, type Turn } from "./01-remember-the-conversation.ts";
import { assistant, BOOK, TURNS } from "./02-remember-the-user.ts";
import { screenWrites } from "./03-keep-secrets-out.ts";

export async function copyMemory(from: FileMemoryStore, to: MemoryStore) {
  await seedMemoryStoreExact(to, await from.exportSnapshot()); // (1)
}

export const FRIDAY: Turn = { sessionId: "maya-friday", userId: "maya", text: BOOK };

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = mkdtempSync(join(tmpdir(), "chatbot-"))
) {
  const file = new FileMemoryStore(join(dir, "memory.json"));
  await send(assistant(provider.id), screenWrites(file), TURNS[0]!, provider); // (1)

  const database = await SqliteVectorMemoryStore.open(join(dir, "memory.db")); // (2)
  await copyMemory(file, database);

  const recalls: string[] = [];
  for (const [name, store] of [["memory.json", file], ["memory.db", database]] as const) {
    const result = await send(assistant(provider.id), screenWrites(store), FRIDAY, provider); // (3)
    const recalled = (result.memoriesRecalled ?? []).map((record) => record.content);
    console.log(`${name.padEnd(12)} recalled: ${recalled.join(" | ")}`);
    console.log(`${"".padEnd(12)} bot: ${result.content}`);
    recalls.push(JSON.stringify(result.memoriesRecalled)); // (4)
  }
  console.log(`same records recalled from both stores: ${recalls[0] === recalls[1]}`);
  await database.close();
  return recalls;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
