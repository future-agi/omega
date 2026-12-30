// Tutorial "Build a chatbot that remembers", step 1: the chatbot remembers the conversation. After
// each turn the runtime stores the user's message and the answer in a memory file. Before each turn
// it recalls the stored turns that match the new message into the model's system prompt.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent,
  createProviderFromModel,
  FileMemoryStore,
  runAgent,
  type MemoryStore,
  type ModelProvider,
  type OmegaAgent
} from "@future-agi/omega-core";

export function assistant(model: string) {
  return agent({
    id: "assistant",
    name: "Travel assistant",
    instructions:
      "You are a travel assistant. When the user tells you a detail, confirm it in one short " +
      "sentence. Answer questions from the memory context, and say so when it holds nothing.",
    model,
    tools: [],
    memory: {
      enabled: true,
      scopes: ["session"], // (1)
      writeUserMessages: true, // (2)
      writeAssistantMessages: true,
      topK: 5 // (3)
    }
  });
}

/** One message from a user, in one conversation. */
export interface Turn {
  readonly sessionId: string;
  readonly userId: string;
  readonly text: string;
}

export async function send(
  bot: OmegaAgent,
  store: MemoryStore,
  turn: Turn,
  provider: ModelProvider
) {
  return runAgent(bot, turn.text, {
    providers: [provider],
    memory: store, // (1)
    run: { sessionId: turn.sessionId, userId: turn.userId } // (2)
  });
}

export const TURNS: readonly Turn[] = [
  {
    sessionId: "trip-1",
    userId: "maya",
    text: "My flight to Lisbon leaves at 07:40 from gate B12."
  },
  { sessionId: "trip-1", userId: "maya", text: "When does my flight leave, and from which gate?" },
  { sessionId: "trip-2", userId: "maya", text: "When does my flight leave?" }
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const results = [];
  for (const turn of TURNS) {
    const store = new FileMemoryStore(file); // (1)
    const result = await send(assistant(provider.id), store, turn, provider);
    const recalled = result.memoriesRecalled?.length ?? 0;
    console.log(`${turn.sessionId} maya: ${turn.text}`);
    console.log(`${turn.sessionId} bot:  ${result.content} (recalled ${recalled})`); // (2)
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
