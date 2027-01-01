// Challenge 2 of "Build a chatbot that remembers": a user changes a preference. The step 2 tool
// adds a record every time, so the old preference would be recalled next to the new one. This tool
// deletes the user's earlier fact on the same topic before it saves the new one.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProviderFromModel,
  FileMemoryStore,
  tool,
  type MemoryStore,
  type ModelProvider
} from "@future-agi/omega-core";
import { send, type Turn } from "../01-remember-the-conversation.ts";
import { assistant } from "../02-remember-the-user.ts";

export function rememberLatest(store: MemoryStore) {
  return tool({
    name: "remember",
    description: "Save a lasting preference of the user, replacing one on the same topic.",
    inputSchema: { fact: "string" },
    execute: async ({ fact }: { fact: string }, context) => {
      const userId = context.userId;
      if (userId === undefined) return { saved: false, reason: "No signed-in user." };
      const topic = `${fact.split(":")[0]}:`; // (1)
      const earlier = (await store.list("user")).filter(
        (record) => record.ownerId === userId && record.content.startsWith(topic) // (2)
      );
      for (const record of earlier) await store.delete(record.id); // (3)
      const saved = await context.remember({
        scope: "user",
        ownerId: userId,
        kind: "preference",
        tags: ["profile"],
        importance: 0.8,
        content: fact
      });
      return { saved: true, fact: saved.content, replaced: earlier.length };
    }
  });
}

export const TURNS: readonly Turn[] = [
  { sessionId: "maya-monday", userId: "maya", text: "I'm vegetarian. Please remember that." },
  { sessionId: "maya-june", userId: "maya", text: "I eat fish now. Please remember that." }
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const store = new FileMemoryStore(file);
  const bot = assistant(provider.id, [rememberLatest(store)]); // (4)
  for (const turn of TURNS) {
    const result = await send(bot, store, turn, provider);
    for (const call of result.toolResults) console.log(`saved: ${JSON.stringify(call.content)}`);
  }
  const profile = (await store.list("user")).filter((record) => record.ownerId === "maya");
  console.log(`maya's profile: ${profile.map((record) => record.content).join(" | ")}`);
  return profile;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
