// Tutorial "Build a chatbot that remembers", step 2: the chatbot remembers each user across
// conversations. A `remember` tool saves a lasting preference at the `user` scope, owned by the
// signed-in user; recall brings it into every later conversation of that user, and no other's.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent,
  createProviderFromModel,
  FileMemoryStore,
  tool,
  type ModelProvider
} from "@future-agi/omega-core";
import { send, type Turn } from "./01-remember-the-conversation.ts";

export const remember = tool({
  name: "remember",
  description: "Save a lasting preference of the signed-in user, such as a seat or a meal.",
  inputSchema: { fact: "string" },
  execute: async ({ fact }: { fact: string }, context) => {
    if (context.userId === undefined) return { saved: false, reason: "No signed-in user." }; // (1)
    const saved = await context.remember({
      scope: "user", // (2)
      ownerId: context.userId, // (3)
      kind: "preference",
      tags: ["profile"],
      importance: 0.8,
      content: fact
    });
    return { saved: true, fact: saved.content };
  }
});

export function assistant(model: string, tools = [remember]) {
  return agent({
    id: "assistant",
    name: "Travel assistant",
    instructions:
      "You are a travel assistant. Apply every preference in the memory context. When the user " +
      "states a lasting preference, save it with remember, as one sentence that starts with what " +
      "it is about, such as 'Meal preference: ...'. Reply in one sentence.", // (1)
    model,
    tools,
    memory: {
      enabled: true,
      scopes: ["user", "session"], // (2)
      writeUserMessages: true,
      writeAssistantMessages: true,
      topK: 5
    }
  });
}

export const BOOK = "Book my seat on Friday's flight to Oslo and order my meal.";

export const TURNS: readonly Turn[] = [
  {
    sessionId: "maya-monday",
    userId: "maya",
    text: "I'm vegetarian, and I always want a window seat. Please remember that."
  },
  { sessionId: "maya-friday", userId: "maya", text: BOOK },
  { sessionId: "sam-friday", userId: "sam", text: BOOK }
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const results = [];
  for (const turn of TURNS) {
    const result = await send(assistant(provider.id), new FileMemoryStore(file), turn, provider);
    console.log(`${turn.sessionId}: ${result.content}`);
    for (const call of result.toolResults) console.log(`  saved: ${JSON.stringify(call.content)}`);
    const profile = (result.memoriesRecalled ?? []).filter((record) => record.scope === "user");
    const recalled = profile.map((record) => record.content).join(" | ");
    if (turn.text === BOOK) console.log(`  recalled: ${recalled || "nothing"}`);
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
