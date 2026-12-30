// Tutorial "Build a chatbot that remembers", step 5: erase a user. Find every record the user owns,
// erase each one with a receipt that proves what was removed without keeping it, and check that the
// chatbot no longer recalls it while another user's memory stays.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProviderFromModel,
  FileMemoryStore,
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemory,
  type MemoryStore,
  type ModelProvider
} from "@future-agi/omega-core";
import { send, type Turn } from "./01-remember-the-conversation.ts";
import { assistant, BOOK, TURNS } from "./02-remember-the-user.ts";
import { screenWrites } from "./03-keep-secrets-out.ts";

export async function eraseUser(store: MemoryStore, userId: string) {
  const owned = (await store.list()).filter((record) => record.ownerId === userId); // (1)
  const receipts = [];
  for (const record of owned) {
    const receipt = await verifiablyDeleteMemory(store, record.id, {
      reason: "The user asked to be forgotten.",
      requestedBy: "privacy@example.com"
    });
    if (!receipt.found || !receipt.verified || receipt.auditContentResidual) { // (2)
      throw new Error(`Erasure of ${record.id} is incomplete.`);
    }
    receipts.push(memoryDeletionReceiptToJson(receipt)); // (3)
  }
  return receipts;
}

export const SAM_MONDAY: Turn = {
  sessionId: "sam-monday",
  userId: "sam",
  text: "I always want an aisle seat. Please remember that."
};

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const store = new FileMemoryStore(file);
  const bot = assistant(provider.id);
  for (const turn of [TURNS[0]!, SAM_MONDAY]) await send(bot, screenWrites(store), turn, provider);

  const receipts = await eraseUser(store, "maya"); // (1)
  for (const receipt of receipts) {
    const sha = String(receipt.contentSha256).slice(0, 12);
    console.log(`erased a ${receipt.scope} record: sha256 ${sha}, verified ${receipt.verified}`);
  }
  const results = [];
  for (const userId of ["maya", "sam"]) {
    const turn = { sessionId: `${userId}-friday`, userId, text: BOOK };
    const result = await send(bot, screenWrites(store), turn, provider); // (2)
    console.log(`${userId}, new conversation: ${result.content}`);
    results.push(result);
  }
  const left = (JSON.stringify({ records: await store.list(), operations: await store.listOperations() })).includes("vegetarian"); // (3) read through the store
  console.log(`"vegetarian" anywhere in memory.json: ${left}`);
  return { receipts, results };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
