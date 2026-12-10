// A conversation per thread id. LangChain and LangGraph keep one with a checkpointer and a
// thread_id; here you keep the messages yourself, in any store, and pass them back as `history`.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [agent({ name: "Assistant", instructions: "Be brief.", model: "openai:gpt-4o-mini" })]
  });
  const threads = new Map<string, Message[]>(); // (1)

  async function ask(threadId: string, question: string) {
    const history = threads.get(threadId) ?? [];
    const result = await app.session({ id: threadId }).run(question, { history }); // (2)
    threads.set(threadId, result.messages.filter((message) => message.role !== "system")); // (3)
    return result.content;
  }

  const answers = [
    await ask("1", "Hi! My name is Bob."),
    await ask("1", "What's my name?"),
    await ask("2", "What's my name?") // (4)
  ];
  for (const answer of answers) console.log(answer);
  return { answers, threads };
}

if (process.argv[1] === import.meta.filename) await main();
