// Before (LangChain.js v1): a conversation kept by a checkpointer under a thread_id, for
// "Conversation memory" on docs/public-docs/get-started/migrate/from-langchain.md. Written for
// that page, not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langchain/short-term-memory

import { createAgent } from "langchain";
import { MemorySaver } from "@langchain/langgraph";

export async function main() {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Be brief.",
    tools: [],
    checkpointer: new MemorySaver()
  });

  async function ask(threadId: string, question: string) {
    const result = await agent.invoke(
      { messages: [{ role: "user", content: question }] },
      { configurable: { thread_id: threadId } }
    );
    return result.messages.at(-1)?.content;
  }

  const answers = [
    await ask("1", "Hi! My name is Bob."),
    await ask("1", "What's my name?"),
    await ask("2", "What's my name?")
  ];
  for (const answer of answers) console.log(answer);
  return answers;
}
