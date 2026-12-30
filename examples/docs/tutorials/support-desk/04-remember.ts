// Tutorial "Build a support desk", step 4: the desk remembers each conversation. It saves the
// transcript and the agent that answered, and the next message goes back to that agent with the
// transcript as history. The file survives a restart.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, type Message, type ModelProvider } from "@future-agi/omega-core";
import { createDesk } from "./03-triage.ts";

/** What the desk keeps per conversation: who has it now, and every message so far. */
export interface Conversation {
  readonly agentId: string;
  readonly history: Message[];
}

export const HELD_REPLY = "A person from our security team will reply here shortly.";

export function createSupportDesk(file: string, provider: ModelProvider) {
  const desk = createDesk(provider);
  const load = (): Record<string, Conversation> =>
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}; // (1)

  async function reply(conversationId: string, userId: string, text: string) {
    const saved = load()[conversationId];
    const result = await desk.run(saved?.agentId ?? "triage", text, {
      sessionId: conversationId, // (2)
      userId,
      history: saved?.history ?? [], // (3)
      maxHandoffs: 1
    });
    const history = result.messages.filter((message) => message.role !== "system");
    const conversation: Conversation = { agentId: result.agentId, history }; // (4)
    writeFileSync(file, JSON.stringify({ ...load(), [conversationId]: conversation }));
    const held = result.metadata?.handoffBlocked !== undefined;
    return { result, text: held ? HELD_REPLY : String(result.content) }; // (5)
  }

  return { reply };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "support-desk-")), "conversations.json")
) {
  const turns = [
    "I was charged twice for order A-1042. Please refund the extra charge.",
    "Thanks. When will I see the money?"
  ];
  const results = [];
  for (const [index, text] of turns.entries()) {
    const desk = createSupportDesk(file, provider); // (1)
    const { result, text: answer } = await desk.reply("chat-7", "customer-1", text);
    const chain = result.metadata?.handoffChain as string[] | undefined;
    console.log(`turn ${index + 1} (${chain?.join(" -> ") ?? result.agentId}): ${answer}`);
    results.push(result);
  }
  const sent = results[1]!.messages.filter((message) => message.role !== "system").length - 2;
  console.log(`turn 2 sent the model ${sent} earlier messages`);
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
