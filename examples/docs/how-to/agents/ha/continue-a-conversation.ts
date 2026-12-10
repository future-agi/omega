// How-to: continue a conversation across requests and restarts. Keep each conversation's transcript
// in a file, and send it back as `history` on the next run. Each `### Step` of the page includes one
// range of this file, in order.
// Step 1, with the imports: build the app once, when your process starts.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileMemoryStore,
  agent,
  createOmega,
  createProviderFromModel,
  type Message,
  type OmegaApp
} from "@omega/core";

export function createChatApp() {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Order desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
}

// Step 2: load the conversation so far.
export async function loadHistory(file: string): Promise<Message[]> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Message[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // (1)
    throw error;
  }
}

// Step 3: answer the new message with the history, then save the transcript.
export async function reply(app: OmegaApp, dir: string, conversationId: string, text: string) {
  if (!/^[\w-]+$/.test(conversationId)) throw new Error(`Bad conversation id: ${conversationId}`);
  const file = join(dir, `${conversationId}.json`); // (1)
  const history = await loadHistory(file);
  const result = await app.session({ id: conversationId }).run(text, { history }); // (2)
  const transcript = result.messages.filter((message) => message.role !== "system"); // (3)
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(transcript));
  return result;
}

// Step 4: two requests, with a restart between them.
export async function main(dir = ".omega/conversations") {
  const first = await reply(createChatApp(), dir, "c-42", "My order number is A-1042.");
  const second = await reply(createChatApp(), dir, "c-42", "Which order did I mention?"); // (1)
  console.log(`first answer: ${first.content}`);
  console.log(`second answer: ${second.content}`);
  return { first, second };
}

// Variation: a structured reply in the same conversation.
export async function replyAsJson(app: OmegaApp, history: Message[], text: string) {
  const { value, run } = await app.session({ id: "c-42" }).runJson(text, {
    history,
    output: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }
  });
  return { value, history: run.messages.filter((message) => message.role !== "system") }; // (1)
}

// Variation: let memory recall earlier turns instead of sending them.
export function createRecallingApp(memoryFile: string) {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory: new FileMemoryStore(memoryFile), // (1)
    agents: [
      agent({
        name: "Order desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (2)
      })
    ]
  });
}

if (process.argv[1] === import.meta.filename) await main();
